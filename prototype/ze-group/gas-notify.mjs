// ze -> GAS signed metadata notifications (task 04 ↔ 05, ai-gas #71 verifyZeCallback).
// Apps Script cannot read request headers, so the signature travels in the JSON body:
//   {action: "ze_group_callback", timestamp, nonce, signature, event_json}
//   signature = hex HMAC-SHA256(secret, ["POST", "ze_group_callback", timestamp, nonce, sha256hex(event_json)].join("\n"))
// event_json is metadata only: {type: "head"|"final", room_id, head_seq}. Never a body.
//
// Delivery: one pending event per (room, type), newest head_seq wins (coalescing), so a burst
// of ledger appends costs at most one GAS doPost per (room, type) per flush (inbound to GAS:
// no GAS UrlFetch is spent). A failed send
// is retried with exponential back-off (base..max) and never blocks the ledger or Slack path.
// Each attempt gets a fresh timestamp/nonce (GAS rejects nonce reuse). Logs are counts only.
import {createHmac, createHash, randomBytes} from 'node:crypto';

const sha = s => createHash('sha256').update(s).digest('hex');
export const CALLBACK_ACTION = 'ze_group_callback';

export function callbackUrlOk(url) {
  return typeof url === 'string' && !/[\s#]/.test(url) &&
    (/^https:\/\/[^\s/]+\//.test(url) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(url));
}

export function signCallback({secret, event, timestamp, nonce}) {
  const event_json = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(['POST', CALLBACK_ACTION, String(timestamp), nonce, sha(event_json)].join('\n')).digest('hex');
  return {action: CALLBACK_ACTION, timestamp, nonce, signature, event_json};
}

export function createGasNotifier({url, secret, fetchImpl = fetch, now = () => Date.now(), nonce = () => randomBytes(18).toString('base64url'),
  log = () => {}, baseDelayMs = 2000, maxDelayMs = 5 * 60 * 1000, timeoutMs = 15000}) {
  if (!callbackUrlOk(url)) throw Error('gas callback url invalid');
  if (typeof secret !== 'string' || secret.length < 32) throw Error('hmac secret required');
  const pending = new Map(); // `${room}:${type}` -> {event, attempts, dueAt}
  let chain = Promise.resolve();

  function enqueue(type, room_id, head_seq) {
    const k = `${room_id}:${type}`;
    const prev = pending.get(k);
    if (prev && prev.event.head_seq >= head_seq) return;
    // Keep the back-off of an already failing key; a new head does not reset it.
    pending.set(k, {event: {type, room_id, head_seq}, attempts: prev?.attempts ?? 0, dueAt: prev?.dueAt ?? 0});
  }

  async function sendOne(k, item) {
    const body = JSON.stringify(signCallback({secret, event: item.event, timestamp: Math.floor(now() / 1000), nonce: nonce()}));
    let ok = false;
    try {
      const res = await fetchImpl(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs)});
      let reply = null;
      try { reply = JSON.parse(await res.text()); } catch { /* non-JSON = failure */ }
      ok = res.ok && reply?.ok === true;
    } catch { ok = false; }
    const cur = pending.get(k);
    if (ok) {
      // Only drop it if nothing newer was queued while we were sending.
      if (cur && cur.event.head_seq <= item.event.head_seq) pending.delete(k);
      else if (cur) { cur.attempts = 0; cur.dueAt = 0; }
      log({event: 'gas-notify', type: item.event.type, room: item.event.room_id, ok: true, head_seq: item.event.head_seq});
    } else if (cur) {
      cur.attempts += 1;
      cur.dueAt = now() + Math.min(maxDelayMs, baseDelayMs * 2 ** (cur.attempts - 1));
      log({event: 'gas-notify', type: item.event.type, room: item.event.room_id, ok: false, attempts: cur.attempts});
    }
    return ok;
  }

  // Send everything that is due. Serial: never two in flight; a flush requested while one
  // runs is chained after it, so an event queued mid-send is not left waiting for the next tick.
  async function runFlush() {
    let sent = 0, failed = 0;
    for (const [k, item] of [...pending]) {
      if (item.dueAt > now()) continue;
      if (await sendOne(k, {event: {...item.event}})) sent += 1; else failed += 1;
    }
    return {sent, failed, pending: pending.size};
  }
  function flush() {
    chain = chain.then(runFlush, runFlush);
    return chain;
  }

  return {
    head: (room_id, head_seq) => enqueue('head', room_id, head_seq),
    final: (room_id, head_seq) => enqueue('final', room_id, head_seq),
    flush,
    pending: () => pending.size,
  };
}
