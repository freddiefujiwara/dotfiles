// GAS ⇄ ze: HMAC-SHA256 over method, path, timestamp, nonce and body digest.
// Browser → ze: per-user bearer tokens (stored as SHA-256 digests) scoped to rooms.
// Browser → ze (GAS-minted): 10-minute, single-room HMAC viewer tokens (see createViewerVerifier).
// There is no shared long-lived viewer token.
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

// Short-lived, room-scoped viewer token minted by GAS (ai-gas #71 zeViewerToken) after its
// owner-session check, signed with the shared GAS⇄ze HMAC secret:
//   base64url(JSON {v:1, room, exp}) + "." + hex HMAC-SHA256(secret, "viewer\n" + room + "\n" + exp)
// Read-only scope (GET messages/events of that one room). Rejects: other room (403),
// expired / too-far-future exp, tampered payload or signature (401).
export const VIEWER_TTL_SEC = 600;
export function createViewerVerifier({secret, now = () => Date.now(), maxTtlSec = VIEWER_TTL_SEC, skewSec = 60}) {
  if (typeof secret !== 'string' || secret.length < 32) throw Error('hmac secret required');
  return function verifyViewer(token, roomId) {
    const m = /^([A-Za-z0-9_-]{16,256})\.([a-f0-9]{64})$/.exec(token ?? '');
    if (!m) return null;
    let p;
    try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return {ok: false, status: 401, error: 'unauthenticated'}; }
    if (!p || p.v !== 1 || typeof p.room !== 'string' || !/^[a-f0-9]{32}$/.test(p.room) || !Number.isSafeInteger(p.exp)) return {ok: false, status: 401, error: 'unauthenticated'};
    const expected = createHmac('sha256', secret).update(`viewer\n${p.room}\n${p.exp}`).digest('hex');
    if (!safeEq(m[2], expected)) return {ok: false, status: 401, error: 'unauthenticated'};
    const t = now() / 1000;
    if (p.exp <= t || p.exp > t + maxTtlSec + skewSec) return {ok: false, status: 401, error: 'token expired'};
    if (p.room !== roomId) return {ok: false, status: 403, error: 'forbidden'};
    return {ok: true, principal: 'viewer', viewer: true};
  };
}

// users: [{user, tokenSha256, rooms: [room_id...]}]; verifyViewer: optional createViewerVerifier().
export function createUserAuthorizer(users, verifyViewer = null) {
  const byDigest = new Map();
  for (const u of users) {
    if (typeof u.user !== 'string' || !/^[a-f0-9]{64}$/.test(u.tokenSha256) || !Array.isArray(u.rooms)) throw Error('invalid user entry');
    byDigest.set(u.tokenSha256, {user: u.user, rooms: new Set(u.rooms)});
  }
  return function authorize(headers, roomId) {
    const v = /^Bearer (\S+)$/.exec(headers.authorization ?? '');
    if (v && verifyViewer && v[1].includes('.')) return verifyViewer(v[1], roomId) ?? {ok: false, status: 401, error: 'unauthenticated'};
    const m =/^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(headers.authorization ?? '');
    if (!m) return {ok: false, status: 401, error: 'unauthenticated'};
    const u = byDigest.get(sha(m[1]));
    if (!u) return {ok: false, status: 401, error: 'unauthenticated'};
    if (!u.rooms.has(roomId)) return {ok: false, status: 403, error: 'forbidden'};
    return {ok: true, principal: u.user};
  };
}
