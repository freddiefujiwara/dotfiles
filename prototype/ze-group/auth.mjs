// GAS ⇄ ze: HMAC-SHA256 over method, path, timestamp, nonce and body digest.
// Browser → ze: per-user bearer tokens (stored as SHA-256 digests) scoped to rooms.
// There is no shared viewer token.
import {createHmac, createHash, timingSafeEqual} from 'node:crypto';

const sha = s => createHash('sha256').update(s).digest('hex');
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function sign({secret, method, path, timestamp, nonce, body = ''}) {
  return createHmac('sha256', secret).update([method, path, String(timestamp), nonce, sha(body)].join('\n')).digest('hex');
}

export function createHmacVerifier({secret, windowSec = 300, now = () => Date.now()}) {
  if (typeof secret !== 'string' || secret.length < 32) throw Error('hmac secret required');
  const seen = new Map(); // nonce -> expiry ms
  return function verify({method, path, headers, body}) {
    const ts = Number(headers['x-ze-timestamp']), nonce = headers['x-ze-nonce'], sig = headers['x-ze-signature'];
    const t = now();
    for (const [n, exp] of seen) if (exp < t) seen.delete(n);
    if (!Number.isSafeInteger(ts) || Math.abs(t / 1000 - ts) > windowSec) return {ok: false, error: 'stale request'};
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return {ok: false, error: 'invalid nonce'};
    if (!safeEq(sig, sign({secret, method, path, timestamp: ts, nonce, body}))) return {ok: false, error: 'bad signature'};
    if (seen.has(nonce)) return {ok: false, error: 'replayed nonce'};
    seen.set(nonce, t + windowSec * 2000);
    return {ok: true, principal: 'gas'};
  };
}

// users: [{user, tokenSha256, rooms: [room_id...]}]
export function createUserAuthorizer(users) {
  const byDigest = new Map();
  for (const u of users) {
    if (typeof u.user !== 'string' || !/^[a-f0-9]{64}$/.test(u.tokenSha256) || !Array.isArray(u.rooms)) throw Error('invalid user entry');
    byDigest.set(u.tokenSha256, {user: u.user, rooms: new Set(u.rooms)});
  }
  return function authorize(headers, roomId) {
    const m = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(headers.authorization ?? '');
    if (!m) return {ok: false, status: 401, error: 'unauthenticated'};
    const u = byDigest.get(sha(m[1]));
    if (!u) return {ok: false, status: 401, error: 'unauthenticated'};
    if (!u.rooms.has(roomId)) return {ok: false, status: 403, error: 'forbidden'};
    return {ok: true, principal: u.user};
  };
}
