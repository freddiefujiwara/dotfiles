// HTTP surface of the ze group store (contract 02 draft):
//   GET  /rooms/:room_id/messages?after_seq=N&limit=50   browser (per-user) or GAS (HMAC)
//   GET  /rooms/:room_id/events                          SSE: {seq} notifications only, no body
//   POST /rooms/:room_id/messages                        GAS (HMAC); client_message_id idempotent, 409 on fingerprint mismatch
//   POST /rooms/:room_id/delivery                        GAS (HMAC); metadata only (marker/delivery)
// Reads never touch GAS: a page reload costs zero GAS UrlFetch.
import http from 'node:http';
import {validRoom} from './ledger.mjs';

const MAX_BODY = 64 * 1024;
const json = (res, status, obj) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(obj)); };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Optional (live service): `allowRoom(room)` isolates an instance to its rooms; `control`
// handles HMAC-only POST /rooms/:id/watch and /final; `health()` backs GET /healthz.
// `allowOrigins`: exact browser origins (e.g. https://freddiefujiwara.com) allowed to read
// cross-origin. Only GET messages/events with an Authorization header; no cookies/credentials.
export function createServer({ledger, verifyHmac, authorizeUser, heartbeatMs = 25000, allowRoom = () => true, allowRegistration = () => false, allowMessage = () => true, control = null, health = null, allowOrigins = []}) {
  const origins = new Set(allowOrigins);
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://ze.invalid');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      res.setHeader('Vary', 'Origin');
      if (origins.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (req.method === 'OPTIONS') {
      // CORS preflight: allowed origin + read-only route + GET + authorization header only.
      const pm = /^\/rooms\/([^/]+)\/(messages|events)$/.exec(url.pathname);
      const reqHeaders = String(req.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
      if (!origins.has(origin) || !pm || !validRoom(pm[1]) || !allowRoom(pm[1]) ||
          req.headers['access-control-request-method'] !== 'GET' || !reqHeaders.every(h => h === 'authorization')) {
        res.writeHead(403, {'Cache-Control': 'no-store'}); return res.end();
      }
      res.writeHead(204, {'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Max-Age': '600', 'Cache-Control': 'no-store'});
      return res.end();
    }
    if (health && req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, health());
    const m = /^\/rooms\/([^/]+)\/(messages|events|delivery|watch|final)$/.exec(url.pathname);
    if (!m || !validRoom(m[1])) return json(res, 404, {ok: false, error: 'not found'});
    const [, room, what] = m;
    // Registration is the only route reachable for a not-yet-registered room,
    // and only through the same signed GAS control surface. Viewer bearer
    // tokens do not make a room exist or authorize registration.
    const registration = !allowRoom(room) && req.method === 'POST' && what === 'watch' && allowRegistration(room);
    if (!allowRoom(room) && !registration) return json(res, 404, {ok: false, error: 'not found'});
    if ((what === 'watch' || what === 'final') && !control) return json(res, 404, {ok: false, error: 'not found'});
    let body = '';
    try { body = await readBody(req); } catch { return json(res, 413, {ok: false, error: 'too large'}); }
    const isGas = 'x-ze-signature' in req.headers;
    if (registration && !isGas) return json(res, 404, {ok: false, error: 'not found'});
    const auth = isGas
      ? verifyHmac({method: req.method, path: url.pathname + url.search, headers: req.headers, body})
      : authorizeUser(req.headers, room);
    if (!auth.ok) return json(res, auth.status ?? 401, {ok: false, error: auth.error});

    if (req.method === 'GET' && what === 'messages') {
      const after = url.searchParams.has('after_seq') ? Number(url.searchParams.get('after_seq')) : 0;
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 50;
      const r = ledger.list(room, after, limit);
      return json(res, r.status, r);
    }
    if (req.method === 'GET' && what === 'events') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no'});
      // Client resumes with GET messages?after_seq=<last seen>; the stream only says "head moved".
      // `id:` lets EventSource send Last-Event-ID on reconnect; the head is re-sent on connect anyway.
      const ev = seq => `id: ${seq}\nevent: head\ndata: ${JSON.stringify({seq})}\n\n`;
      res.write(`retry: 3000\n${ev(ledger.head(room))}`);
      const off = ledger.subscribe(e => { if (e.room_id === room) res.write(ev(e.seq)); });
      const hb = setInterval(() => res.write(': hb\n\n'), heartbeatMs);
      res.on('close', () => { off(); clearInterval(hb); });
      return;
    }
    if (req.method === 'POST' && ['messages', 'delivery', 'watch', 'final'].includes(what)) {
      if (!isGas) return json(res, 403, {ok: false, error: 'forbidden'});
      let input;
      try { input = JSON.parse(body); } catch { return json(res, 400, {ok: false, error: 'invalid json'}); }
      if (input?.room_id !== room) return json(res, 400, {ok: false, error: 'room mismatch'});
      if (what === 'watch' || what === 'final') {
        const r = await control[what](input);
        return json(res, r.status ?? (r.ok ? 200 : 400), r);
      }
      if (what === 'messages' && !allowMessage(room, input)) return json(res, 400, {ok:false,error:'room binding mismatch'});
      const r = what === 'messages' ? ledger.upsert(input) : ledger.setDelivery(input);
      // Callback replies carry metadata only. client_message_id is the stored id: when Slack
      // collection got there first it is `slack:<channel>:<ts>`, and GAS must use that for delivery.
      if (r.ok) return json(res, r.status, {ok: true, duplicate: r.duplicate, seq: r.message.seq, client_message_id: r.message.client_message_id, delivery: r.message.delivery, marker: r.message.marker});
      return json(res, r.status, r);
    }
    return json(res, 405, {ok: false, error: 'method not allowed'});
  });
}
