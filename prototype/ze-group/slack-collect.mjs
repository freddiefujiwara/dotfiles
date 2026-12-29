// Slack → ze canonical store. Replaces the per-view GAS group_read path:
// one collector per watched thread, incremental by `oldest`, stops watching
// 15 min after final or 48 h after the thread started.
const TS = /^\d{10}\.\d{6}$/;
const decode = text => text.replace(/&(amp|lt|gt);/g, (_, code) => ({amp: '&', lt: '<', gt: '>'})[code]);
const GROUP_MARKER = /^\[\/ai-group:(?:root|msg|route|reply):[A-Za-z0-9:_.-]+\]$/;
const tsMs = ts => Math.round(Number(ts) * 1000);
export const STOP_AFTER_FINAL_MS = 15 * 60 * 1000;
export const STOP_AFTER_START_MS = 48 * 60 * 60 * 1000;

// GAS posts through one shared Slack sender. Only explicitly mapped user
// identities can carry its managed markers. The last marker, not an arbitrary
// leading label, determines the author. Match the room and recipient exactly.
export function managedSlackMessage(message, room_id) {
  const text = String(message.text ?? '');
  const match = /\n\n\[\/ai-group:(root|msg|reply):([a-f0-9]{32})(?::([A-Za-z0-9_-]{12,80}))?(?::(muse|instinct|duet):(\d{10}\.\d{6}))?\]$/.exec(text);
  if (!match || match[2] !== room_id || match.index + match[0].length !== text.length) return null;
  const [, kind, room, id, recipient, ts] = match;
  if (kind === 'root') return !id && !recipient && (!message.thread_ts || message.thread_ts === message.ts) && text.startsWith('/ai グループ: ') ? {skip: true} : null;
  if (!id) return null;
  const body = decode(text.slice(0, match.index));
  if (kind === 'msg') return !recipient ? {author: 'user', body, marker: `msg:${room}:${id}`} : null;
  const prefix = /^【(Muse|Instinct|Duet)】/i.exec(body);
  if (!recipient || !prefix || prefix[1].toLowerCase() !== recipient) return null;
  // Keep the visible Slack text, including any genuine or generated notice.
  return {author: recipient, body: body.slice(prefix[0].length), marker: `reply:${room}:${id}:${recipient}:${ts}`};
}

// A directly posted owner reply has the same decoded body as GAS adoption.
// GAS stores no Slack file refs for adoption; keep ze's refs and use the
// deterministic adoption marker for safe reconciliation with that GAS row.
export function directOwnerSlackMessage(message, room_id) {
  const raw = String(message.text ?? '');
  if (!TS.test(message.thread_ts ?? '') || !TS.test(message.ts ?? '') || message.ts <= message.thread_ts ||
      (message.subtype && message.subtype !== 'file_share') ||
      GROUP_MARKER.test(raw.split('\n').pop()) || /^【(?:Muse|Instinct|Duet)(?:・受付)?】/.test(raw)) return null;
  return {author:'user', body:decode(raw), marker:`msg:${room_id}:slack-${message.ts.replace('.', '')}`};
}

// Map one Slack message to the ledger shape. `authorOf` decides user/muse/instinct/duet
// from bot/user ids; unknown senders are recorded as 'user'.
// 02 v1 §3: Slack-originated rows are keyed `slack:<channel_id>:<slack_ts>`; Slack's own
// client_msg_id is not relied on (a GAS-posted row with another id merges by slack_ts).
export function fromSlack({room_id, channel_id, message, authorOf, observedAt = () => new Date().toISOString()}) {
  if (!message || !TS.test(message.ts ?? '')) return null;
  const deleted = message.subtype === 'message_deleted' || message.subtype === 'tombstone';
  const edited = message.edited?.ts && TS.test(message.edited.ts) ? new Date(tsMs(message.edited.ts)).toISOString() : null;
  const managed = authorOf.managed?.(message, room_id) ?? authorOf.direct?.(message, room_id);
  if (managed?.skip) return null;
  return {
    room_id, channel_id,
    slack_ts: message.ts,
    thread_ts: message.thread_ts && message.thread_ts !== message.ts ? message.thread_ts : null,
    client_message_id: `slack:${channel_id}:${message.ts}`,
    author: managed?.author ?? authorOf(message),
    body: deleted ? '' : (managed?.body ?? String(message.text ?? '')),
    ...(managed?.marker ? {marker: managed.marker} : {}),
    attachments: (message.files ?? []).map(f => ({id: f.id, name: f.name, mimetype: f.mimetype})),
    created_at: new Date(tsMs(message.ts)).toISOString(),
    edited_at: edited,
    deleted_at: deleted ? observedAt() : null,
  };
}

// slackReplies({channel, ts, oldest, cursor}) -> {messages, next_cursor}
export function createCollector({ledger, slackReplies, authorOf, now = () => Date.now()}) {
  const watches = new Map(); // `${room}:${channel}:${thread}` -> state

  function watch({room_id, channel_id, thread_ts}) {
    const k = `${room_id}:${channel_id}:${thread_ts}`;
    if (!watches.has(k)) watches.set(k, {room_id, channel_id, thread_ts, oldest: null, finalAt: null, startedAt: tsMs(thread_ts), stopped: false});
    return k;
  }
  function markFinal(key, at = now()) { const w = watches.get(key); if (w && w.finalAt === null) w.finalAt = at; }
  // New activity after final (a later watch): clear final/stopped. The 48 h start rule still applies.
  function revive(key) { const w = watches.get(key); if (w) { w.finalAt = null; w.stopped = false; } }
  const active = w => !w.stopped && now() - w.startedAt < STOP_AFTER_START_MS && (w.finalAt === null || now() - w.finalAt < STOP_AFTER_FINAL_MS);

  // One pass. On a transport failure the cursor is not advanced, so the next
  // pass re-reads from the same point and upsert dedups.
  async function poll(key) {
    const w = watches.get(key);
    if (!w) return {ok: false, error: 'unknown watch'};
    if (!active(w)) { w.stopped = true; return {ok: true, stopped: true, calls: 0, applied: 0}; }
    let cursor, calls = 0, applied = 0, newest = w.oldest;
    const batch = [];
    try {
      do {
        const page = await slackReplies({channel: w.channel_id, ts: w.thread_ts, oldest: w.oldest, cursor});
        calls += 1;
        // An error body or a page that says "more" without a cursor is a partial read.
        if (!page || page.ok === false || (page.has_more && !page.next_cursor)) throw Error('partial');
        batch.push(...(page.messages ?? []));
        cursor = page.next_cursor || undefined;
      } while (cursor);
    } catch {
      return {ok: false, error: 'slack unavailable', calls, applied: 0};
    }
    for (const msg of batch.sort((a, b) => Number(a.ts) - Number(b.ts))) {
      const ev = fromSlack({room_id: w.room_id, channel_id: w.channel_id, message: msg, authorOf});
      if (TS.test(msg.ts ?? '') && (!newest || Number(msg.ts) > Number(newest))) newest = msg.ts;
      if (!ev) continue;
      const prev = ev.deleted_at && ledger.rowsOf(w.room_id).find(row => row.channel_id === w.channel_id && row.slack_ts === msg.ts);
      if (prev) { ev.author = prev.author; ev.thread_ts = prev.thread_ts; }
      const r = ledger.upsert(ev);
      if (r.ok && !r.duplicate) applied += 1;
    }
    w.oldest = newest;
    return {ok: true, stopped: false, calls, applied};
  }

  // After a verified full read, incremental polling may continue from its newest ts.
  function advance(key, ts) { const w = watches.get(key); if (w && TS.test(ts ?? '') && (!w.oldest || Number(ts) > Number(w.oldest))) w.oldest = ts; }

  return {watch, markFinal, revive, poll, advance, active: key => { const w = watches.get(key); return Boolean(w && active(w)); }};
}
