#!/usr/bin/env node
// Task 06: history migration / reconciliation, Slack -> ze canonical store (02 v1, Muse 2026-12-28 15:32 JST).
//
// - Reads the whole thread (conversations.replies, no `oldest`). Only a complete read is
//   judged: failure, partial page or 429 => nothing is written, nothing is deleted.
// - Upserts every Slack message in slack_ts order, then an absence pass tombstones known
//   rows of this thread that Slack no longer returns.
// - Dry-run by default (runs against a private temp copy). Report = counts + head_seq only,
//   never bodies. Re-running on the same Slack state applies 0 and keeps seq unchanged.
// - --apply takes a snapshot (copy + sha256 manifest) first; --rollback restores a snapshot.
//   JSONL lines are never edited in place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {openLedger, validRoom, representationPair} from './ledger.mjs';
import {fromSlack, managedSlackMessage, directOwnerSlackMessage} from './slack-collect.mjs';

const TS = /^\d{10}\.\d{6}$/;
const CHANNEL = /^[CDG][A-Z0-9]{8,12}$/;

export class SlackReadError extends Error {
  constructor(message, retryAfter = null) { super(message); this.retryAfter = retryAfter; }
}

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const privateDir = d => { const st = fs.statSync(d); return st.isDirectory() && (st.mode & 0o077) === 0; };

// slackReplies({channel, ts, cursor}) -> {ok?, messages, has_more?, next_cursor?}; may throw
// (err.status 429 / err.retryAfter honoured). Returns every message or throws SlackReadError.
export async function readWholeThread({slackReplies, channel, ts, maxPages = 200}) {
  const all = [];
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    let res;
    try {
      res = await slackReplies({channel, ts, cursor});
    } catch (e) {
      throw new SlackReadError(e?.status === 429 ? 'rate limited' : 'slack unavailable', e?.retryAfter ?? null);
    }
    if (!res || res.ok === false || !Array.isArray(res.messages)) throw new SlackReadError('partial response');
    all.push(...res.messages);
    cursor = res.next_cursor || undefined;
    if (res.has_more && !cursor) throw new SlackReadError('partial response');
    if (!cursor) return all;
  }
  throw new SlackReadError('too many pages');
}

const sameContent = (a, b) => a.body === b.body && JSON.stringify(a.attachments) === JSON.stringify(b.attachments);

// Apply one complete Slack read of a thread to a ledger. Pure with respect to Slack.
export function reconcile({ledger, room_id, channel_id, thread_ts, messages, authorOf, observedAt}) {
  const c = {slack_messages: 0, create: 0, edit: 0, forced_edit: 0, delete: 0, duplicate: 0, conflict: 0, invalid: 0, kept_gas: 0};
  const inThread = row => row.channel_id === channel_id && (row.slack_ts === thread_ts || row.thread_ts === thread_ts);
  const allKnown = ledger.rowsOf(room_id);
  const known = new Map(allKnown.filter(inThread).map(r => [r.slack_ts, r]));
  const seen = new Set();
  const sorted = [...messages].filter(m => TS.test(m?.ts ?? '')).sort((a, b) => Number(a.ts) - Number(b.ts) || (a.ts < b.ts ? -1 : 1));
  c.invalid += messages.length - sorted.length;
  // A malformed timestamp means this is not a trustworthy full read. Do
  // nothing (especially no absence tombstones), even for otherwise valid rows.
  if (c.invalid) { c.slack_messages = new Set(sorted.map(m=>m.ts)).size; return c; }
  // A repeated logical marker at another Slack ts makes a complete read
  // ambiguous. Check before writes/deletes, including historical ledger rows.
  const markerKeys = new Map();
  const events = new Map();
  const checkMarker = row => {
    if (!row?.marker) return;
    const key = row.channel_id + ':' + row.slack_ts;
    const seenKey = markerKeys.get(row.marker);
    if (seenKey && seenKey !== key) c.conflict += 1;
    else markerKeys.set(row.marker,key);
  };
  for (const row of allKnown) checkMarker(row);
  for (const msg of sorted) {
    const ev = fromSlack({room_id, channel_id, message:msg, authorOf, observedAt});
    events.set(msg,ev);
    checkMarker(ev);
  }
  if (c.conflict) { c.slack_messages = new Set(sorted.map(m=>m.ts)).size; return c; }
  for (const msg of sorted) {
    if (seen.has(msg.ts)) { c.duplicate += 1; continue; } // same ts twice in one read
    seen.add(msg.ts);
    c.slack_messages += 1;
    const ev = events.get(msg);
    const prev = known.get(msg.ts);
    if (!ev) continue; // managed root is a routing record, not a visible message
    let forced = false;
    if (prev) {
      if (ev.deleted_at) { ev.author = prev.author; ev.thread_ts = prev.thread_ts; }
      // Judge against the stored latest state (not the create fingerprint), so a re-run after
      // a forced edit is a plain duplicate. Identity mismatches are conflicts, never overwritten.
      if (prev.author !== ev.author || prev.thread_ts !== ev.thread_ts || (prev.marker && ev.marker && prev.marker !== ev.marker)) { c.conflict += 1; continue; }
      if (prev.deleted_at) { c.duplicate += 1; continue; } // sticky tombstone
      if (!ev.deleted_at && sameContent(prev, ev)) { c.duplicate += 1; continue; }
      // Slack is the truth: content differs but edited.ts is missing/not newer => edit at observation time.
      if (!ev.deleted_at && !representationPair(prev,ev) && !(ev.edited_at && (!prev.edited_at || ev.edited_at > prev.edited_at))) { ev.edited_at = observedAt(); forced = true; }
    }
    const r = ledger.upsert(ev);
    if (r.status === 400) c.invalid += 1;
    else if (!r.ok) c.conflict += 1; // 409: reported, never overwritten
    else if (r.duplicate) c.duplicate += 1;
    else if (r.status === 201) c.create += 1;
    else if (r.message.deleted_at) c.delete += 1;
    else { c.edit += 1; if (forced) c.forced_edit += 1; }
  }
  // A read containing any invalid row or conflict is not a trustworthy
  // absence witness. Preserve live rows until a clean, complete read.
  if (c.conflict || c.invalid) return c;
  // Absence pass: known, live, Slack-origin, not returned by a complete read => deleted in Slack.
  // Origin contract (04/05): only rows ze collected from Slack (`slack:<channel>:<ts>`) are
  // tombstoned by absence. GAS-origin rows (any other client_message_id) are kept and counted;
  // a real Slack deletion of those still lands via the explicit deletion subtypes above, and
  // tombstones already recorded stay sticky.
  for (const [ts, row] of known) {
    if (seen.has(ts) || row.deleted_at) continue;
    if (!String(row.client_message_id).startsWith(`slack:${channel_id}:`)) { c.kept_gas += 1; continue; }
    const r = ledger.tombstone({room_id, channel_id, slack_ts: ts, deleted_at: observedAt()});
    if (r.ok && !r.duplicate) c.delete += 1;
  }
  return c;
}

function validate({room_id, channel_id, thread_ts}) {
  if (!validRoom(room_id)) throw Error('invalid room_id');
  if (typeof channel_id !== 'string' || !CHANNEL.test(channel_id)) throw Error('invalid channel_id');
  if (typeof thread_ts !== 'string' || !TS.test(thread_ts)) throw Error('invalid thread_ts');
}

export function snapshot({dir, room_id, snapshotDir, stamp}) {
  if (!privateDir(snapshotDir)) throw Error('private snapshot directory required');
  const file = path.join(dir, `${room_id}.jsonl`);
  const absent = !fs.existsSync(file);
  const bytes = absent ? Buffer.alloc(0) : fs.readFileSync(file);
  const base = path.join(snapshotDir, `${room_id}.${stamp}`);
  if (fs.existsSync(`${base}.json`)) throw Error('snapshot exists');
  if (!absent) fs.writeFileSync(`${base}.jsonl`, bytes, {mode: 0o600, flag: 'wx'});
  const manifest = {room_id, absent, sha256: sha256(bytes), bytes: bytes.length, snapshot: absent ? null : path.basename(`${base}.jsonl`)};
  fs.writeFileSync(`${base}.json`, JSON.stringify(manifest) + '\n', {mode: 0o600, flag: 'wx'});
  return {manifest: `${base}.json`, ...manifest};
}

// Restore the room file to exactly the snapshot bytes (verified by sha256 before and after).
export function rollback({dir, manifest}) {
  const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (!validRoom(m.room_id)) throw Error('invalid manifest');
  const file = path.join(dir, `${m.room_id}.jsonl`);
  if (m.absent) {
    fs.rmSync(file, {force: true});
    return {ok: true, room_id: m.room_id, restored: 'absent', sha256: m.sha256};
  }
  const bytes = fs.readFileSync(path.join(path.dirname(manifest), m.snapshot));
  if (sha256(bytes) !== m.sha256 || bytes.length !== m.bytes) throw Error('snapshot checksum mismatch');
  const tmp = `${file}.rollback-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  if (sha256(fs.readFileSync(file)) !== m.sha256) throw Error('restore verification failed');
  return {ok: true, room_id: m.room_id, restored: 'file', sha256: m.sha256};
}

export async function migrate({dir, room_id, channel_id, thread_ts, slackReplies, authorOf = () => 'user', apply = false, snapshotDir = null,
  now = () => new Date().toISOString()}) {
  validate({room_id, channel_id, thread_ts});
  if (!privateDir(dir)) throw Error('private ledger directory required');
  if (apply && !snapshotDir) throw Error('--apply requires a snapshot directory');
  // Read Slack first: on any failure nothing below runs (no write, no delete, no cursor).
  let messages;
  try {
    messages = await readWholeThread({slackReplies, channel: channel_id, ts: thread_ts});
  } catch (e) {
    if (!(e instanceof SlackReadError)) throw e;
    return {ok: false, mode: apply ? 'apply' : 'dry-run', error: e.message, retry_after: e.retryAfter, applied: 0};
  }
  const file = path.join(dir, `${room_id}.jsonl`);
  let target = dir, tmp = null, snap = null;
  if (!apply) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-group-dryrun-'));
    fs.chmodSync(tmp, 0o700);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(tmp, `${room_id}.jsonl`));
    target = tmp;
  } else {
    snap = snapshot({dir, room_id, snapshotDir, stamp: now().replace(/[^0-9]/g, '')});
  }
  try {
    const ledger = openLedger(target, {now});
    const before = ledger.head(room_id);
    const counts = reconcile({ledger, room_id, channel_id, thread_ts, messages, authorOf, observedAt: now});
    const head = ledger.head(room_id);
    return {ok: counts.conflict === 0 && counts.invalid === 0, mode: apply ? 'apply' : 'dry-run', ...counts, applied: head - before, head_seq_before: before, head_seq: head,
      ...(snap ? {snapshot: path.basename(snap.manifest), snapshot_sha256: snap.sha256} : {})};
  } finally {
    if (tmp) fs.rmSync(tmp, {recursive: true, force: true});
  }
}

// --- CLI -------------------------------------------------------------------------------
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a.startsWith('--') && i + 1 < argv.length) o[a.slice(2)] = argv[++i];
    else throw Error(`unknown argument: ${a}`);
  }
  return o;
}

export function slackWebReplies(token, fetchImpl = fetch, base = 'https://slack.com/api') {
  return async ({channel, ts, cursor, oldest}) => {
    const q = new URLSearchParams({channel, ts, limit: '200', inclusive: 'true'});
    if (cursor) q.set('cursor', cursor);
    if (oldest) q.set('oldest', oldest);
    const res = await fetchImpl(`${base}/conversations.replies?${q}`, {headers: {authorization: `Bearer ${token}`}, signal: AbortSignal.timeout(30000)});
    if (res.status === 429) throw Object.assign(Error('rate limited'), {status: 429, retryAfter: Number(res.headers.get('retry-after')) || null});
    if (!res.ok) throw Object.assign(Error('http'), {status: res.status});
    const body = await res.json();
    return {ok: body.ok, messages: body.messages, has_more: body.has_more, next_cursor: body.response_metadata?.next_cursor};
  };
}

// authors file: {"<slack user/bot id>": "muse" | "instinct" | "duet" | "user"}; others => user.
export function authorResolver(map = {}) {
  const mapped = m => map[m.bot_id] ?? map[m.user];
  const resolve = m => mapped(m) ?? 'user';
  // A managed marker can only originate from an explicitly configured shared
  // bot. The owner user mapping is only for direct human messages, not relays.
  resolve.managed = (m, room) => m.bot_id && map[m.bot_id] === 'user' ? managedSlackMessage(m, room) : null;
  resolve.direct = (m, room) => map[m.user] === 'user' && (!m.bot_id || map[m.bot_id] === 'user') ? directOwnerSlackMessage(m, room) : null;
  return resolve;
}

export async function main(argv, {env = process.env, out = s => process.stdout.write(s + '\n'), fetchImpl = fetch} = {}) {
  const o = parseArgs(argv);
  if (o.rollback) { out(JSON.stringify(rollback({dir: o.dir, manifest: o.rollback}))); return 0; }
  if (!env.SLACK_BOT_TOKEN) throw Error('SLACK_BOT_TOKEN is required');
  const authors = o.authors ? JSON.parse(fs.readFileSync(o.authors, 'utf8')) : {};
  const report = await migrate({dir: o.dir, room_id: o.room, channel_id: o.channel, thread_ts: o.thread, apply: Boolean(o.apply),
    snapshotDir: o['snapshot-dir'] ?? null, slackReplies: slackWebReplies(env.SLACK_BOT_TOKEN, fetchImpl), authorOf: authorResolver(authors)});
  out(JSON.stringify(report));
  return report.ok ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
