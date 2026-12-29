#!/usr/bin/env node
// Staging-only stand-in for the GAS /exec endpoint that receives ze -> GAS metadata callbacks.
// Verifies like ai-gas #71 verifyZeCallback: HMAC over POST/ze_group_callback/timestamp/nonce/
// sha256(event_json), ±300 s, nonce once. Listens on 127.0.0.1 only. Never stores bodies.
//   POST /exec               the callback ({action, timestamp, nonce, signature, event_json})
//   POST /_ctl/fail {on}     answer 500 while on (GAS outage)
//   GET  /_ctl/events        {accepted:[event], rejected:{reason:n}}
//   node fake-gas.mjs <port> <secret-file>   (secret file: JSON {hmacSecret}, 0600)
import http from 'node:http';
import fs from 'node:fs';
import {createHmac, createHash, timingSafeEqual} from 'node:crypto';

const [port, secretFile] = process.argv.slice(2);
if (!port || !secretFile) { process.stderr.write('usage: fake-gas.mjs <port> <secret-file>\n'); process.exit(1); }
const secret = JSON.parse(fs.readFileSync(secretFile, 'utf8')).hmacSecret;
const sha = s => createHash('sha256').update(s).digest('hex');
const seen = new Set(), accepted = [], rejected = {};
let fail = false;
const send = (res, code, obj) => { res.writeHead(code, {'content-type': 'application/json'}); res.end(JSON.stringify(obj)); };
const reject = (res, reason) => { rejected[reason] = (rejected[reason] ?? 0) + 1; send(res, 200, {ok: false, error: reason}); };

http.createServer((req, res) => {
  let s = '';
  req.on('data', c => { s += c; });
  req.on('end', () => {
    if (req.url === '/_ctl/events') return send(res, 200, {accepted, rejected});
    if (req.url === '/_ctl/fail') { fail = Boolean(JSON.parse(s || '{}').on); return send(res, 200, {ok: true, fail}); }
    if (req.url !== '/exec' || req.method !== 'POST') return send(res, 404, {ok: false});
    if (fail) return send(res, 500, {ok: false, error: 'injected outage'});
    let b;
    try { b = JSON.parse(s); } catch { return reject(res, 'bad json'); }
    if (b.action !== 'ze_group_callback') return reject(res, 'bad action');
    if (!Number.isSafeInteger(b.timestamp) || Math.abs(Date.now() / 1000 - b.timestamp) > 300) return reject(res, 'stale');
    const want = createHmac('sha256', secret).update(['POST', 'ze_group_callback', String(b.timestamp), b.nonce, sha(b.event_json)].join('\n')).digest('hex');
    if (typeof b.signature !== 'string' || b.signature.length !== want.length || !timingSafeEqual(Buffer.from(b.signature), Buffer.from(want))) return reject(res, 'bad signature');
    if (seen.has(b.nonce)) return reject(res, 'replayed nonce');
    seen.add(b.nonce);
    const ev = JSON.parse(b.event_json);
    accepted.push({...ev, keys: Object.keys(ev).sort().join(',')});
    send(res, 200, {ok: true});
  });
}).listen(Number(port), '127.0.0.1');
