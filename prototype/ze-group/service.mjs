#!/usr/bin/env node
// Live ze group service (task 04): ledger + HTTP/SSE + Slack collection in one process,
// run by systemd (`ze-group@<instance>.service`). 02 v1 (Muse 2026-12-28 15:32 JST).
//
//   node service.mjs <config.json>
//
// - Incremental poll of each watched thread every `pollIntervalMs` (cursor never advances on failure).
// - Full-page reconciliation (06 `reconcile`) every `reconcileIntervalMs` (15 min), on watch
//   registration, before `final`, at restart, and once more when a watch stops. A failed,
//   partial or 429 read deletes nothing.
// - Watches persist in <dataDir>/watches.json (atomic replace), so a restart resumes them.
// - `allowRooms` isolates an instance (staging rooms/port/data never overlap production).
// - Logs are counts only: never bodies, tokens or secrets.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {openLedger, validRoom} from './ledger.mjs';
import {createHmacVerifier, createUserAuthorizer, createViewerVerifier} from './auth.mjs';
import {createGasNotifier, callbackUrlOk} from './gas-notify.mjs';
import {createServer} from './server.mjs';
import {createCollector} from './slack-collect.mjs';
import {readWholeThread, reconcile, slackWebReplies, authorResolver, SlackReadError} from './migrate.mjs';

const TS = /^\d{10}\.\d{6}$/;
const CHANNEL = /^[CDG][A-Z0-9]{8,12}$/;
export const DEFAULTS = Object.freeze({listenHost: '127.0.0.1', pollIntervalMs: 20000, reconcileIntervalMs: 15 * 60 * 1000,
  slackApiBase: 'https://slack.com/api', enabled: true, allowDynamicRooms: false});

const privateFile = f => (fs.statSync(f).mode & 0o077) === 0;

export function loadConfig(file) {
  if (!privateFile(file)) throw Error('config must not be group/world readable');
  const c = {...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8'))};
  if (typeof c.mode !== 'string' || !c.mode) throw Error('config.mode required');
  if (!Number.isInteger(c.listenPort) || c.listenPort < 1024 || c.listenPort > 65535) throw Error('config.listenPort invalid');
  if (!Array.isArray(c.allowRooms) || !c.allowRooms.length || !c.allowRooms.every(validRoom)) throw Error('config.allowRooms required');
  if (!Array.isArray(c.allowChannels) || !c.allowChannels.length || !c.allowChannels.every(x => CHANNEL.test(x))) throw Error('config.allowChannels required');
  if (typeof c.allowDynamicRooms !== 'boolean') throw Error('config.allowDynamicRooms must be boolean');
  if (typeof c.dataDir !== 'string' || typeof c.secretsFile !== 'string') throw Error('config.dataDir/secretsFile required');
  if (c.allowOrigins !== undefined && (!Array.isArray(c.allowOrigins) || !c.allowOrigins.every(o => typeof o === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(o)))) throw Error('config.allowOrigins invalid');
  if (c.gasCallbackUrl !== undefined && c.gasCallbackUrl !== null && !callbackUrlOk(c.gasCallbackUrl)) throw Error('config.gasCallbackUrl invalid');
  if (c.mode === 'production') {
    // Production: agent bots must map to their author so Slack-collected agent rows never 409
    // against the GAS-posted copy (author integration), and replies must reach GAS.
    if (!c.authors || typeof c.authors !== 'object' || !Object.keys(c.authors).length) throw Error('config.authors required in production');
    if (!c.gasCallbackUrl) throw Error('config.gasCallbackUrl required in production');
  }
  if (!privateFile(c.secretsFile)) throw Error('secrets file must be private');
  const s = JSON.parse(fs.readFileSync(c.secretsFile, 'utf8'));
  return {config: c, secrets: {hmacSecret: s.hmacSecret, slackToken: s.slackToken ?? null}};
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

export function createService({config, secrets, fetchImpl = fetch, now = () => Date.now(), log = () => {}, setTimer = setInterval, clearTimer = clearInterval}) {
  const ledger = openLedger(config.dataDir);
  const rooms = new Set(config.allowRooms), channels = new Set(config.allowChannels);
  const dynamic = config.allowDynamicRooms === true;
  const dormant = []; // preserve registrations when the feature/channel is disabled
  const slackReplies = secrets.slackToken ? slackWebReplies(secrets.slackToken, fetchImpl, config.slackApiBase) : null;
  const authorOf = authorResolver(config.authors ?? {});
  const collector = slackReplies ? createCollector({ledger, slackReplies, authorOf, now}) : null;
  const watchFile = path.join(config.dataDir, 'watches.json');
  const watches = new Map(); // key -> {room_id, channel_id, thread_ts, finalAt, stopped, lastFull}
  const queues = new Map();  // key -> promise chain (poll / reconcile never overlap per thread)
  const iso = () => new Date(now()).toISOString();
  const notifier = config.gasCallbackUrl ? createGasNotifier({url: config.gasCallbackUrl, secret: secrets.hmacSecret, fetchImpl, now, log}) : null;
  // During restart reconciliation publish one current state per recovered room,
  // rather than sending intermediate ledger changes and then the same head again.
  const recovering = new Set();
  const kick = () => { notifier?.flush().catch(e => log({event: 'error', error: e.message})); };
  if (notifier) ledger.subscribe(e => { if (rooms.has(e.room_id) && !recovering.has(e.room_id)) { notifier.head(e.room_id, e.seq); kick(); } });

  const persist = () => writeAtomic(watchFile, JSON.stringify([...dormant, ...watches.values()].map(({room_id, channel_id, thread_ts, finalAt, stopped, registered}) =>
    ({room_id, channel_id, thread_ts, finalAt, stopped, ...(registered ? {registered: true} : {})}))) + '\n');
  const serial = (key, fn) => { const p = (queues.get(key) ?? Promise.resolve()).then(fn, fn); queues.set(key, p.catch(() => {})); return p; };

  async function fullReconcile(key, why, verifiedMessages = null) {
    const w = watches.get(key);
    let messages;
    try {
      messages = verifiedMessages ?? await readWholeThread({slackReplies, channel: w.channel_id, ts: w.thread_ts});
    } catch (e) {
      if (!(e instanceof SlackReadError)) throw e;
      w.lastFull = {ok: false, at: iso(), why, error: e.message};
      // Back off (honouring Retry-After) instead of re-reading the whole thread every poll.
      w.nextFullAt = now() + Math.max(config.pollIntervalMs, (e.retryAfter ?? 0) * 1000);
      log({event: 'reconcile', why, room: w.room_id, ok: false, error: e.message, retry_after: e.retryAfter});
      return {ok: false, error: e.message, retry_after: e.retryAfter};
    }
    const before = ledger.head(w.room_id);
    const c = reconcile({ledger, room_id: w.room_id, channel_id: w.channel_id, thread_ts: w.thread_ts, messages, authorOf, observedAt: iso});
    const head = ledger.head(w.room_id);
    if (c.conflict || c.invalid) {
      const error = 'reconciliation conflict or invalid row';
      w.lastFull = {ok:false,at:iso(),why,error};
      w.nextFullAt = now() + config.pollIntervalMs;
      log({event:'reconcile',why,room:w.room_id,ok:false,error,...c,applied:head-before,head_seq:head});
      return {ok:false,status:409,error,...c,applied:head-before,head_seq:head};
    }
    w.lastFull = {ok: true, at: iso(), why};
    const newest = messages.reduce((a, m) => (TS.test(m?.ts ?? '') && (!a || Number(m.ts) > Number(a)) ? m.ts : a), null);
    if (newest) collector.advance(key, newest);
    w.nextFullAt = now() + config.reconcileIntervalMs;
    log({event: 'reconcile', why, room: w.room_id, ok: true, ...c, applied: head - before, head_seq: head});
    return {ok: true, ...c, applied: head - before, head_seq: head};
  }

  const binding = room => [...watches.values()].find(w => w.room_id === room);
  function validWatch(i, registration = false) {
    if (!validRoom(i?.room_id) || (!rooms.has(i.room_id) && !(dynamic && registration))) return {ok: false, status: 404, error: 'not found'};
    if (!channels.has(i.channel_id) || typeof i.thread_ts !== 'string' || !TS.test(i.thread_ts)) return {ok: false, status: 400, error: 'invalid watch'};
    const bound = dynamic && binding(i.room_id);
    if (bound && (bound.channel_id !== i.channel_id || bound.thread_ts !== i.thread_ts)) return {ok:false,status:409,error:'room binding mismatch'};
    if (!config.enabled) return {ok: false, status: 503, error: 'disabled'};
    if (!collector) return {ok: false, status: 503, error: 'slack not configured'};
    return null;
  }

  function addWatch({room_id, channel_id, thread_ts, finalAt = null, stopped = false, registered = false}) {
    const key = collector.watch({room_id, channel_id, thread_ts});
    if (!watches.has(key)) watches.set(key, {room_id, channel_id, thread_ts, finalAt: null, stopped: false, lastFull: null, nextFullAt: 0});
    const w = watches.get(key);
    if (finalAt !== null && w.finalAt === null) { w.finalAt = finalAt; collector.markFinal(key, finalAt); }
    if (stopped) w.stopped = true;
    if (registered) w.registered = true;
    return key;
  }

  // Stop rule (02): 15 min after final or 48 h after thread start; one last full read first.
  async function tick(key) {
    const w = watches.get(key);
    if (w.stopped) return;
    if (!collector.active(key)) {
      if (now() < (w.nextFullAt ?? 0) && w.lastFull && !w.lastFull.ok) return;
      const r = await fullReconcile(key, 'stop');
      if (!r.ok) return; // keep trying; never stop on an unverified state
      w.stopped = true; persist();
      log({event: 'watch-stopped', room: w.room_id});
      return;
    }
    if (now() >= (w.nextFullAt ?? 0)) { await fullReconcile(key, 'interval'); return; }
    if (w.lastFull && !w.lastFull.ok) return; // in back-off: no incremental reads either
    const r = await collector.poll(key);
    if (!r.ok) log({event: 'poll', room: w.room_id, ok: false, error: r.error});
    else if (r.applied) log({event: 'poll', room: w.room_id, ok: true, calls: r.calls, applied: r.applied, head_seq: ledger.head(w.room_id)});
  }

  // This is called only after the HTTP router verifies a fresh GAS HMAC.
  // A newly requested room remains unlisted and unreadable until Slack proves
  // that the root belongs to this room in the configured private group channel.
  // The journaled watch is the registration; restart restores only registrations
  // with this explicit marker and a still-allowed channel.
  async function register(input) {
    const bad = validWatch(input, true); if (bad) return bad;
    if (rooms.has(input.room_id)) return watchKnown(input);
    let messages;
    try { messages = await readWholeThread({slackReplies, channel: input.channel_id, ts: input.thread_ts}); }
    catch (e) {
      if (!(e instanceof SlackReadError)) throw e;
      return {ok:false,status:503,error:e.message};
    }
    const root = messages.filter(m => m?.ts === input.thread_ts);
    if (root.length !== 1 || !authorOf.managed(root[0], input.room_id)?.skip
      || messages.some(m => m?.ts !== input.thread_ts && m?.thread_ts !== input.thread_ts)) {
      return {ok:false,status:409,error:'unverified room root'};
    }
    const key = addWatch({room_id:input.room_id,channel_id:input.channel_id,thread_ts:input.thread_ts,registered:true});
    // Use the same complete verified read, without a second Slack request.
    const r = await fullReconcile(key, 'register', messages);
    if (!r.ok) { watches.delete(key); return {ok:false,status:r.status ?? 503,error:r.error,reconcile:{ok:false,error:r.error}}; }
    try { persist(); }
    catch { watches.delete(key); return {ok:false,status:503,error:'registration persistence failed'}; }
    rooms.add(input.room_id);
    if (notifier) { notifier.head(input.room_id, r.head_seq); kick(); }
    return {ok:true,status:200,watching:true,reconcile:{ok:true,head_seq:r.head_seq}};
  }

  async function watchKnown(input) {
      const bad = validWatch(input); if (bad) return bad;
      const key = addWatch({room_id:input.room_id,channel_id:input.channel_id,thread_ts:input.thread_ts});
      // Re-watch after final/stop (new activity in the room) revives the watch.
      const w0 = watches.get(key);
      if (w0.stopped || w0.finalAt !== null) { w0.stopped = false; w0.finalAt = null; w0.nextFullAt = 0; collector.revive(key); }
      persist();
      const r = await serial(key, () => fullReconcile(key, 'watch'));
      if (!r.ok) return {ok:false,status:r.status ?? 503,error:r.error,reconcile:{ok:false,error:r.error}};
      return {ok: true, status: 200, watching: !watches.get(key).stopped, reconcile: {ok:true,head_seq:r.head_seq}};
  }

  const control = {
    async watch(input) {
      if (dynamic && validRoom(input?.room_id)) return serial('registration:' + input.room_id, () => register(input));
      return watchKnown(input);
    },
    async final(input) {
      const bad = validWatch(input); if (bad) return bad;
      const key = addWatch({room_id:input.room_id,channel_id:input.channel_id,thread_ts:input.thread_ts});
      const r = await serial(key, () => fullReconcile(key, 'final'));
      if (!r.ok) return {ok:false,status:r.status ?? 503,error:r.error,reconcile:{ok:false,error:r.error}};
      const w = watches.get(key);
      if (w.finalAt === null) { w.finalAt = now(); collector.markFinal(key, w.finalAt); }
      persist();
      if (notifier && !recovering.has(w.room_id)) { notifier.final(w.room_id, ledger.head(w.room_id)); kick(); }
      return {ok: true, status: 200, final_at: new Date(w.finalAt).toISOString(), reconcile: {ok:true,head_seq:r.head_seq}};
    },
  };

  const server = createServer({
    ledger,
    verifyHmac: createHmacVerifier({secret: secrets.hmacSecret, now}),
    authorizeUser: createUserAuthorizer(config.users ?? [], createViewerVerifier({secret: secrets.hmacSecret, now})),
    allowOrigins: config.allowOrigins ?? [],
    allowRoom: r => rooms.has(r),
    allowRegistration: () => dynamic,
    allowMessage: (room,input) => {
      const w = dynamic && binding(room);
      return !w || (input.channel_id === w.channel_id && (input.thread_ts === w.thread_ts ||
        (input.slack_ts === w.thread_ts && input.thread_ts == null)));
    },
    control,
    health: () => ({ok: true, mode: config.mode, enabled: config.enabled, slack: Boolean(collector),
      watches: [...watches.values()].filter(w => !w.stopped).length, gas_notify_pending: notifier ? notifier.pending() : null}),
  });

  let timer = null;
  async function start() {
    if (collector && fs.existsSync(watchFile)) {
      for (const w of JSON.parse(fs.readFileSync(watchFile, 'utf8'))) {
        if (!validRoom(w.room_id) || !TS.test(w.thread_ts ?? '') || !CHANNEL.test(w.channel_id ?? '')) continue;
        if (!channels.has(w.channel_id) || (!rooms.has(w.room_id) && !(dynamic && w.registered === true))) {
          if (w.registered === true) dormant.push(w);
          continue;
        }
        const bound = dynamic && binding(w.room_id);
        if (bound && (bound.channel_id !== w.channel_id || bound.thread_ts !== w.thread_ts)) throw Error('conflicting persisted room binding');
        if (dynamic && w.registered === true) rooms.add(w.room_id);
        addWatch(w);
      }
    }
    if (notifier && collector && config.enabled) {
      for (const w of watches.values()) recovering.add(w.room_id);
    }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.listenPort, config.listenHost, resolve); });
    log({event: 'listening', mode: config.mode, port: server.address().port, watches: watches.size});
    if (!collector || !config.enabled) return;
    // Restart: verify every live watch against a full Slack read before polling resumes.
    await Promise.all([...watches.keys()].filter(k => !watches.get(k).stopped).map(k => serial(k, () => fullReconcile(k, 'restart'))));
    // Pending callbacks live in memory. Restore the current durable room state
    // even when reconciliation applied zero changes. A stopped watch may still
    // have a lost final callback. An active non-final watch takes precedence.
    for (const room of recovering) {
      const current = [...watches.values()].filter(w => w.room_id === room);
      const final = current.some(w => w.finalAt !== null) &&
        !current.some(w => !w.stopped && w.finalAt === null);
      const head = ledger.head(room);
      if (final) notifier.final(room, head);
      else notifier.head(room, head);
    }
    if (recovering.size) { recovering.clear(); kick(); }
    timer = setTimer(() => { kick(); for (const k of watches.keys()) serial(k, () => tick(k)).catch(e => log({event: 'error', error: e.message})); }, config.pollIntervalMs);
  }

  async function stop() {
    if (timer) clearTimer(timer);
    await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    await Promise.allSettled([...queues.values()]);
    if (collector) persist();
  }

  const tickAll = () => Promise.all([...watches.keys()].map(k => serial(k, () => tick(k))));
  return {start, stop, server, ledger, tickAll, control, notifier, port: () => server.address()?.port};
}

export async function main(argv, {log = o => process.stdout.write(JSON.stringify({at: new Date().toISOString(), ...o}) + '\n')} = {}) {
  if (argv.length !== 1) throw Error('usage: service.mjs <config.json>');
  const {config, secrets} = loadConfig(argv[0]);
  const svc = createService({config, secrets, log});
  await svc.start();
  const shutdown = sig => { log({event: 'shutdown', signal: sig}); svc.stop().then(() => process.exit(0), () => process.exit(1)); };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return svc;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(e => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
