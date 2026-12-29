// ze canonical store for /ai group messages (task 04, contract: Muse 02 draft 2026-12-28 13:01 JST).
// Append-only: every accepted change is one JSON line in <dir>/<room>.jsonl, fsync'd
// before the caller is acknowledged. seq is assigned here and is the only ordering truth.
// GAS never holds message bodies; it only learns metadata (seq, marker, delivery).
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const AUTHORS = Object.freeze(['user', 'muse', 'instinct', 'duet']);
export const DELIVERY = Object.freeze(['pending', 'sent', 'receipt', 'reply', 'final', 'failed', 'unknown']);
// 'unknown' = response lost after send: above sent, below any confirmed receipt.
const DELIVERY_RANK = {pending: 0, sent: 1, unknown: 1.5, receipt: 2, reply: 3, final: 4, failed: 4};
const TERMINAL = new Set(['final', 'failed']);
const TS = /^\d{10}\.\d{6}$/;
const ROOM = /^[a-f0-9]{32}$/;
const CHANNEL = /^[CDG][A-Z0-9]{8,12}$/;
// GAS reply ID: gas:<32 room>:<up to 80 request>:<8 agent>:<17 timestamp>.
const CLIENT_ID = /^[A-Za-z0-9._:-]{8,144}$/;
const MARKER = /^[A-Za-z0-9:._-]{1,200}$/;
const MAX_BODY = 40000;
const MAX_ATTACH = 20;

export const validRoom = r => typeof r === 'string' && ROOM.test(r);
const iso = v => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const str = (v, max) => typeof v === 'string' && v.length <= max;

// Attachments are references only. Never keep bytes or URLs (Slack private URLs carry auth).
function attachmentRefs(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_ATTACH) return null;
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !/^F[A-Z0-9]{6,20}$/.test(a.id)) return null;
    out.push({id: a.id, name: str(a.name, 255) ? a.name : null, mimetype: str(a.mimetype, 100) ? a.mimetype : null});
  }
  return out;
}

// Fingerprint of the immutable identity of a POST. Same client_message_id with a
// different fingerprint is a conflict (409), never a silent overwrite.
export function fingerprint(m) {
  return createHash('sha256').update(JSON.stringify([m.room_id, m.channel_id, m.slack_ts, m.thread_ts, m.author, m.body, m.attachments])).digest('hex');
}

const RELAY_NOTICE = '\n\n（応答の添付はこのグループに転載していません。）';
const sameRefs = (a, b) => JSON.stringify(a.attachments) === JSON.stringify(b.attachments);

// Verify only the documented representation difference across GAS and Slack.
// Never drop Slack's visible text or file references, and never relax arbitrary
// replay conflicts, marker mismatches or differences between two GAS writes.
export function representationPair(prev, incoming, inputId = incoming.client_message_id) {
  const slackInput = inputId.startsWith('slack:');
  const gasInput = inputId.startsWith('gas:');
  const pair = (slackInput && prev.client_message_id.startsWith('gas:')) ||
    (gasInput && prev.client_message_id.startsWith('slack:'));
  if (!pair || !prev.marker || incoming.marker !== prev.marker) return false;
  const slack = slackInput ? incoming : prev, gas = slackInput ? prev : incoming;
  if (slack.author === 'user' && slack.marker === `msg:${slack.room_id}:slack-${slack.slack_ts.replace('.', '')}`) {
    return slack.body === gas.body && gas.attachments.length === 0;
  }
  const match = /^reply:([a-f0-9]{32}):[A-Za-z0-9_-]{12,80}:(muse|instinct|duet):\d{10}\.\d{6}$/.exec(slack.marker);
  return Boolean(match && match[1] === slack.room_id && match[2] === slack.author &&
    sameRefs(slack, gas) && slack.body === gas.body + RELAY_NOTICE);
}

export function normalizeMessage(input) {
  const m = input ?? {};
  const out = {
    room_id: m.room_id,
    channel_id: m.channel_id,
    slack_ts: m.slack_ts,
    thread_ts: m.thread_ts ?? null,
    client_message_id: m.client_message_id,
    author: m.author,
    body: m.body ?? '',
    attachments: attachmentRefs(m.attachments),
    created_at: m.created_at,
    edited_at: m.edited_at ?? null,
    deleted_at: m.deleted_at ?? null,
    marker: m.marker ?? null,
    delivery: m.delivery ?? 'pending',
  };
  if (!validRoom(out.room_id) || typeof out.channel_id !== 'string' || !CHANNEL.test(out.channel_id) ||
      typeof out.slack_ts !== 'string' || !TS.test(out.slack_ts) || (out.thread_ts !== null && (typeof out.thread_ts !== 'string' || !TS.test(out.thread_ts))) ||
      typeof out.client_message_id !== 'string' || !CLIENT_ID.test(out.client_message_id) || !AUTHORS.includes(out.author) ||
      !str(out.body, MAX_BODY) || out.attachments === null || !iso(out.created_at) ||
      (out.edited_at !== null && !iso(out.edited_at)) || (out.deleted_at !== null && !iso(out.deleted_at)) ||
      (out.marker !== null && (typeof out.marker !== 'string' || !MARKER.test(out.marker))) || !DELIVERY.includes(out.delivery)) return null;
  if (out.deleted_at) { out.body = ''; out.attachments = []; }
  return out;
}

const slackKey = (channel, ts) => `${channel}:${ts}`;
export const ENVELOPE_V = 1;
export const KINDS = new Set(['create', 'edit', 'delete', 'delivery']);

export function openLedger(dir, {now = () => new Date().toISOString()} = {}) {
  const st = fs.statSync(dir);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0) throw Error('private ledger directory required');
  const rooms = new Map();
  const listeners = new Set();

  function room(id) {
    if (!validRoom(id)) throw Error('invalid room');
    let r = rooms.get(id);
    if (r) return r;
    r = {seq: 0, rows: [], bySlack: new Map(), byClient: new Map(), file: path.join(dir, `${id}.jsonl`)};
    if (fs.existsSync(r.file)) {
      const lines = fs.readFileSync(r.file, 'utf8').split('\n');
      // A torn last line (crash mid-write) was never acknowledged: drop it.
      if (lines.at(-1) !== '') lines.pop();
      for (const line of lines.filter(Boolean)) {
        const e = JSON.parse(line);
        // 02 v1: a missing `v` is v1 (pre-envelope lines); anything newer, an unknown
        // kind or a seq gap means we cannot interpret the file safely: fail closed.
        if ((e.v ?? 1) !== ENVELOPE_V) throw Error('unsupported ledger version');
        if (!KINDS.has(e.kind)) throw Error('unknown ledger kind');
        if (e.seq !== r.seq + 1) throw Error('ledger sequence gap');
        replay(r, e);
      }
    }
    rooms.set(id, r);
    return r;
  }

  function replay(r, e) {
    r.seq = e.seq;
    const k = slackKey(e.row.channel_id, e.row.slack_ts);
    const prev = r.bySlack.get(k);
    if (prev) Object.assign(prev, e.row, {seq: e.seq});
    else {
      const row = {...e.row, seq: e.seq, fingerprint: e.fingerprint};
      r.rows.push(row); r.bySlack.set(k, row); r.byClient.set(row.client_message_id, row);
    }
  }

  function append(r, row, fp, kind) {
    const e = {v: ENVELOPE_V, seq: r.seq + 1, kind, at: now(), fingerprint: fp, row};
    const fd = fs.openSync(r.file, 'a', 0o600);
    try { fs.writeSync(fd, JSON.stringify(e) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    replay(r, e);
    const out = view(r.bySlack.get(slackKey(row.channel_id, row.slack_ts)));
    for (const fn of listeners) fn({room_id: row.room_id, seq: e.seq});
    return out;
  }

  const view = row => { const {fingerprint: _f, ...v} = row; return v; };

  // POST /rooms/:room_id/messages and the Slack collector both land here.
  function upsert(input) {
    const m = normalizeMessage(input);
    if (!m) return {ok: false, status: 400, error: 'invalid message'};
    const r = room(m.room_id);
    const fp = fingerprint(m);
    const inputId = m.client_message_id;
    const byClient = r.byClient.get(m.client_message_id);
    const bySlack = r.bySlack.get(slackKey(m.channel_id, m.slack_ts));
    // A client_message_id may only ever name one Slack message.
    if (m.marker && r.rows.some(row => row.marker === m.marker && row !== bySlack)) return {ok:false,status:409,error:'marker conflict'};
    if (byClient && bySlack !== byClient) return {ok: false, status: 409, error: 'client_message_id conflict'};
    // 02 v1 §3: same (channel_id, slack_ts) under another client_message_id is the same
    // message (GAS POST first, Slack collection later). Keep the stored id.
    if (bySlack && bySlack.client_message_id !== m.client_message_id) m.client_message_id = bySlack.client_message_id;
    const prev = bySlack;
    if (prev && (prev.author !== m.author || prev.thread_ts !== m.thread_ts)) return {ok: false, status: 409, error: 'fingerprint mismatch'};
    if (prev?.marker && m.marker && prev.marker !== m.marker) return {ok:false,status:409,error:'marker mismatch'};
    if (!prev) return {ok: true, status: 201, duplicate: false, message: append(r, m, fp, 'create')};
    // Deletion is a tombstone and sticky: a late resend never resurrects the body.
    if (prev.deleted_at) return {ok: true, status: 200, duplicate: true, message: view(prev)};
    const isEdit = m.edited_at && (!prev.edited_at || m.edited_at > prev.edited_at);
    if (m.deleted_at) {
      const next = {...prev, body: '', attachments: [], deleted_at: m.deleted_at};
      delete next.seq; delete next.fingerprint;
      return {ok: true, status: 200, duplicate: false, message: append(r, next, prev.fingerprint, 'delete')};
    }
    if (isEdit) {
      const next = {...prev, body: m.body, attachments: m.attachments, edited_at: m.edited_at};
      delete next.seq; delete next.fingerprint;
      return {ok: true, status: 200, duplicate: false, message: append(r, next, prev.fingerprint, 'edit')};
    }
    const replayOfCreate = fp === prev.fingerprint;
    const replayOfEdit = m.edited_at !== null && prev.edited_at !== null && m.edited_at <= prev.edited_at; // same or older edit
    if (!replayOfCreate && !replayOfEdit) {
      if (!representationPair(prev, m, inputId)) return {ok: false, status: 409, error: 'fingerprint mismatch'};
      // Slack-first: keep the stored visible representation. GAS-first:
      // enrich from Slack once, then equivalent GAS replays stay idempotent.
      if (inputId.startsWith('slack:') && (prev.body !== m.body || !sameRefs(prev,m))) {
        const next = {...prev, body:m.body, attachments:m.attachments};
        delete next.seq; delete next.fingerprint;
        return {ok:true,status:200,duplicate:false,message:append(r,next,prev.fingerprint,'edit')};
      }
    }
    return {ok: true, status: 200, duplicate: true, message: view(prev)};
  }

  // Reconciliation: a known message is absent from a complete Slack read. Sticky tombstone;
  // a second call is a no-op (no seq consumed).
  function tombstone({room_id, channel_id, slack_ts, deleted_at}) {
    if (!validRoom(room_id) || !iso(deleted_at)) return {ok: false, status: 400, error: 'invalid tombstone'};
    const r = room(room_id), prev = r.bySlack.get(slackKey(channel_id, slack_ts));
    if (!prev) return {ok: false, status: 404, error: 'unknown message'};
    if (prev.deleted_at) return {ok: true, status: 200, duplicate: true, message: view(prev)};
    const next = {...prev, body: '', attachments: [], deleted_at};
    delete next.seq; delete next.fingerprint;
    return {ok: true, status: 200, duplicate: false, message: append(r, next, prev.fingerprint, 'delete')};
  }

  // Read-only view of every row in a room (latest state), for reconciliation.
  const rowsOf = room_id => room(room_id).rows.map(view);

  // Metadata-only callback path (GAS ⇄ ze): marker/delivery, never body.
  function setDelivery({room_id, client_message_id, delivery, marker}) {
    if (!validRoom(room_id) || !DELIVERY.includes(delivery) || (marker != null && !MARKER.test(marker))) return {ok: false, status: 400, error: 'invalid delivery'};
    const r = room(room_id), prev = r.byClient.get(client_message_id);
    if (!prev) return {ok: false, status: 404, error: 'unknown message'};
    if (marker && r.rows.some(row => row.marker === marker && row !== prev)) return {ok:false,status:409,error:'marker conflict'};
    if (prev.marker && marker && prev.marker !== marker) return {ok: false, status: 409, error: 'marker mismatch'};
    // Monotonic: a lost/late callback never moves state backwards; terminal states stick.
    if (TERMINAL.has(prev.delivery) || DELIVERY_RANK[delivery] <= DELIVERY_RANK[prev.delivery]) {
      return {ok: true, status: 200, duplicate: true, message: view(prev)};
    }
    const next = {...prev, delivery, marker: marker ?? prev.marker};
    delete next.seq; delete next.fingerprint;
    return {ok: true, status: 200, duplicate: false, message: append(r, next, prev.fingerprint, 'delivery')};
  }

  // Resend after a lost response: find the row by marker instead of creating a new one.
  function findByMarker(room_id, marker) {
    const r = room(room_id);
    if (!marker) return null;
    const rows = r.rows.filter(x => x.marker === marker);
    return rows.length === 1 ? view(rows[0]) : null;
  }

  // GET /rooms/:room_id/messages?after_seq=N&limit=50
  function list(room_id, afterSeq = 0, limit = 50) {
    const r = room(room_id);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return {ok: false, status: 400, error: 'invalid range'};
    const changed = r.rows.filter(x => x.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    const page = changed.slice(0, limit).map(view);
    return {ok: true, status: 200, messages: page, next_seq: page.length ? page.at(-1).seq : afterSeq, has_more: changed.length > limit, head_seq: r.seq};
  }

  const head = room_id => room(room_id).seq;
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  return {upsert, tombstone, rowsOf, setDelivery, findByMarker, list, head, subscribe};
}
