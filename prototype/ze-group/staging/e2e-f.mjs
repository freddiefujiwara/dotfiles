#!/usr/bin/env node
// F-series staging run: one production-shaped instance (mode "production": authors and
// gasCallbackUrl required, 1 room / 1 channel) against fake Slack + fake GAS, all on 127.0.0.1,
// in a fresh private temp dir. No real Slack, no real GAS, no systemd, nothing outside the temp dir.
// Prints counts/verdicts only (no bodies, no secrets).
//   node prototype/ze-group/staging/e2e-f.mjs [--keep]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes, createHmac} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {sign} from '../auth.mjs';
import {migrate, rollback, slackWebReplies, authorResolver} from '../migrate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Keep the staged thread inside the production 48-hour watch lifetime.
const startTs = Math.floor(Date.now() / 1000) - 60;
const ts = n => `${startTs+n}.000100`;
const ROOM = randomBytes(16).toString('hex'), OTHER = '0'.repeat(32), CH = 'C0STAGEF01', THREAD = ts(0);
const P = {slack: 18942, gas: 18943, ze: 18941};
const SLACK = `http://127.0.0.1:${P.slack}`, GAS = `http://127.0.0.1:${P.gas}`, ZE = `http://127.0.0.1:${P.ze}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-group-f-'));
fs.chmodSync(dir, 0o700);
const dataDir = path.join(dir, 'data'), snapDir = path.join(dir, 'snap');
fs.mkdirSync(dataDir, {mode: 0o700}); fs.mkdirSync(snapDir, {mode: 0o700});
const secret = randomBytes(32).toString('hex'), slackToken = `xoxb-staging-f-${randomBytes(8).toString('hex')}`;
const secretsFile = path.join(dir, 'secrets.json'), cfgFile = path.join(dir, 'config.json'), logFile = path.join(dir, 'service.log');
fs.writeFileSync(secretsFile, JSON.stringify({hmacSecret: secret, slackToken}), {mode: 0o600});
const config = {mode: 'production', listenHost: '127.0.0.1', listenPort: P.ze, dataDir, secretsFile, slackApiBase: SLACK,
  allowRooms: [ROOM], allowChannels: [CH], authors: {B0STAGEMUSE: 'muse'}, gasCallbackUrl: `${GAS}/exec`,
  allowOrigins: ['https://staging.invalid'], pollIntervalMs: 2000, reconcileIntervalMs: 60000, enabled: true, users: []};
const writeCfg = c => fs.writeFileSync(cfgFile, JSON.stringify(c, null, 1), {mode: 0o600});
writeCfg(config);

const kids = [];
const run = (args, log) => { const k = spawn(process.execPath, args, {stdio: ['ignore', log ?? 'ignore', log ?? 'ignore']}); kids.push(k); return k; };
const up = async url => { for (let i = 0; i < 50; i++) { try { await fetch(url); return; } catch { await sleep(100); } } throw Error(`not up: ${url}`); };
let svc = null;
async function startSvc() {
  const fd = fs.openSync(logFile, 'a', 0o600);
  svc = run([path.join(HERE, '..', 'service.mjs'), cfgFile], fd);
  await up(`${ZE}/healthz`);
}
async function stopSvc() { const k = svc; await new Promise(r => { k.once('exit', r); k.kill('SIGTERM'); }); svc = null; }

const ctl = (base, p, b) => fetch(`${base}/_ctl/${p}`, {method: 'POST', body: JSON.stringify(b ?? {})}).then(r => r.json());
const gasEvents = () => fetch(`${GAS}/_ctl/events`).then(r => r.json());
const health = () => fetch(`${ZE}/healthz`).then(r => r.json());
const slackCalls = async () => (await ctl(SLACK, 'stats')).calls;
async function gas(method, p, obj) {
  const body = obj ? JSON.stringify(obj) : '';
  const timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString('hex');
  const r = await fetch(ZE + p, {method, body: body || undefined, headers: {'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
    'x-ze-signature': sign({secret, method, path: p, timestamp, nonce, body})}});
  return {status: r.status, json: await r.json()};
}
const viewer = (room, exp, key = secret) => {
  const payload = Buffer.from(JSON.stringify({v: 1, room, exp})).toString('base64url');
  return `${payload}.${createHmac('sha256', key).update(`viewer\n${room}\n${exp}`).digest('hex')}`;
};
const now = () => Math.floor(Date.now() / 1000);
const get = (room, tok, after = 0) => fetch(`${ZE}/rooms/${room}/messages?after_seq=${after}&limit=200`, {headers: {authorization: `Bearer ${tok}`}});
const list = async () => (await get(ROOM, viewer(ROOM, now() + 300))).json();
const watchBody = {room_id: ROOM, channel_id: CH, thread_ts: THREAD};
const results = {};
const check = (name, ok, detail = {}) => { results[name] = {ok: Boolean(ok), ...detail}; };
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(250); } return false; };

try {
  run([path.join(HERE, 'fake-slack.mjs'), String(P.slack), slackToken]);
  run([path.join(HERE, 'fake-gas.mjs'), String(P.gas), secretsFile]);
  await up(`${SLACK}/_ctl/stats`); await up(`${GAS}/_ctl/events`);

  // F1 production-shaped config: 1 room / 1 channel, authors + gasCallbackUrl, 0600 files.
  await ctl(SLACK, 'post', {ts: THREAD, text: 'parent'});
  for (let i = 1; i <= 3; i++) await ctl(SLACK, 'post', {ts: ts(i), thread_ts: THREAD, text: `m${i}`, ...(i === 2 ? {bot_id: 'B0STAGEMUSE'} : {})});
  await startSvc();
  const h0 = await health();
  check('F1_config_production_1room_1channel', h0.mode === 'production' && config.allowRooms.length === 1 && config.allowChannels.length === 1 &&
    (fs.statSync(cfgFile).mode & 0o077) === 0 && (fs.statSync(secretsFile).mode & 0o077) === 0, {health: h0});

  // F2 watch → full read → signed head callback (metadata only) accepted by GAS-side verification.
  const w = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
  const head1 = w.json.reconcile?.head_seq;
  await until(async () => (await gasEvents()).accepted.some(e => e.type === 'head' && e.head_seq === head1));
  const ev1 = await gasEvents();
  check('F2_watch_and_head_callback', w.status === 200 && head1 > 0 && ev1.accepted.every(e => e.keys === 'head_seq,room_id,type') && !Object.keys(ev1.rejected).length,
    {watch: w.status, head_seq: head1, callbacks: ev1.accepted.length, rejected: ev1.rejected});

  // F3 viewer token (A6 regression on the staging instance).
  const s = {valid: (await get(ROOM, viewer(ROOM, now() + 300))).status, expired: (await get(ROOM, viewer(ROOM, now() - 1))).status,
    tampered: (await get(ROOM, viewer(ROOM, now() + 300).replace(/.$/, c => c === '0' ? '1' : '0'))).status,
    wrong_secret: (await get(ROOM, viewer(ROOM, now() + 300, 'x'.repeat(64)))).status,
    other_room_token: (await get(ROOM, viewer(OTHER, now() + 300))).status, none: (await fetch(`${ZE}/rooms/${ROOM}/messages`)).status,
    unsigned_watch: (await fetch(`${ZE}/rooms/${ROOM}/watch`, {method: 'POST', body: JSON.stringify(watchBody)})).status,
    other_room_watch: (await gas('POST', `/rooms/${OTHER}/watch`, {...watchBody, room_id: OTHER})).status,
    other_channel_watch: (await gas('POST', `/rooms/${ROOM}/watch`, {...watchBody, channel_id: 'C0OTHERCH1'})).status};
  check('F3_auth_boundaries', s.valid === 200 && s.expired === 401 && s.tampered === 401 && s.wrong_secret === 401 && s.other_room_token === 403 &&
    s.none === 401 && s.unsigned_watch === 401 && s.other_room_watch === 404 && s.other_channel_watch === 400, s);

  // F4 GAS outage: Slack collection keeps going, callbacks queue, then drain with the newest head.
  await ctl(GAS, 'fail', {on: true});
  await ctl(SLACK, 'post', {ts: ts(4), thread_ts: THREAD, text: 'm4'});
  await until(async () => (await list()).head_seq > head1);
  const during = {head_seq: (await list()).head_seq, pending: (await health()).gas_notify_pending};
  await ctl(GAS, 'fail', {on: false});
  const drained = await until(async () => (await health()).gas_notify_pending === 0 && (await gasEvents()).accepted.some(e => e.type === 'head' && e.head_seq === during.head_seq), 20000);
  check('F4_gas_outage_retry', during.head_seq > head1 && during.pending > 0 && drained, {during, drained});

  // F5 restart: watches persisted, full read at start (edit/delete/new made while down are caught).
  await stopSvc();
  await ctl(SLACK, 'delete', {ts: ts(3)});
  await ctl(SLACK, 'post', {ts: ts(5), thread_ts: THREAD, text: 'm5'});
  await startSvc();
  await until(async () => (await list()).messages.some(m => m.slack_ts === ts(5)));
  const l5 = await list(), ts5 = l5.messages.map(m => m.slack_ts);
  check('F5_restart_reconcile', (await health()).watches === 1 && l5.messages.find(m => m.slack_ts === ts(3))?.deleted_at &&
    ts5.includes(ts(5)) && ts5.length === new Set(ts5).size, {head_seq: l5.head_seq, rows: l5.messages.length});

  // F10 loss of an in-memory head notification on restart, with no new Slack
  // changes: replay exactly one current signed head, not an extra ledger row.
  await until(async () => (await health()).gas_notify_pending === 0);
  await ctl(GAS, 'fail', {on: true});
  await ctl(SLACK, 'post', {ts: ts(7), thread_ts: THREAD, text: 'm7'});
  const queuedHead = await until(async () => (await list()).head_seq > l5.head_seq &&
    (await health()).gas_notify_pending > 0);
  const h10 = (await list()).head_seq, rows10 = (await list()).messages.length;
  await stopSvc();
  const before10 = (await gasEvents()).accepted.length;
  await ctl(GAS, 'fail', {on: false});
  await startSvc();
  const recovered10 = await until(async () => (await gasEvents()).accepted.slice(before10)
    .some(e => e.type === 'head' && e.head_seq === h10) && (await health()).gas_notify_pending === 0, 20000);
  await sleep(2500);
  const e10 = (await gasEvents()).accepted.slice(before10);
  check('F10_restart_replays_pending_head', queuedHead && recovered10 && e10.length === 1 &&
    e10[0].type === 'head' && e10[0].room_id === ROOM && e10[0].head_seq === h10 &&
    e10[0].keys === 'head_seq,room_id,type' && (await list()).head_seq === h10 &&
    (await list()).messages.length === rows10, {queued: queuedHead, recovered: recovered10, notifications: e10.length});

  // F6 final → signed final callback.
  const f = await gas('POST', `/rooms/${ROOM}/final`, watchBody);
  await until(async () => (await gasEvents()).accepted.some(e => e.type === 'final'));
  check('F6_final_callback', f.status === 200 && (await gasEvents()).accepted.some(e => e.type === 'final' && e.room_id === ROOM), {final: f.status});

  // F11 final notification lost over another restart: resend final, not head.
  await ctl(GAS, 'fail', {on: true});
  const f11 = await gas('POST', `/rooms/${ROOM}/final`, watchBody);
  const queuedFinal = await until(async () => (await health()).gas_notify_pending > 0);
  const h11 = (await list()).head_seq;
  await stopSvc();
  const before11 = (await gasEvents()).accepted.length;
  await ctl(GAS, 'fail', {on: false});
  await startSvc();
  const recovered11 = await until(async () => (await gasEvents()).accepted.slice(before11)
    .some(e => e.type === 'final' && e.head_seq === h11) && (await health()).gas_notify_pending === 0, 20000);
  await sleep(2500);
  const e11 = (await gasEvents()).accepted.slice(before11);
  check('F11_restart_replays_pending_final', f11.status === 200 && queuedFinal && recovered11 &&
    e11.length === 1 && e11[0].type === 'final' && e11[0].room_id === ROOM &&
    e11[0].head_seq === h11 && e11[0].keys === 'head_seq,room_id,type' &&
    (await list()).head_seq === h11 && !Object.keys((await gasEvents()).rejected).length,
    {queued: queuedFinal, recovered: recovered11, notifications: e11.length});

  // F7 rollback step 2: enabled:false → watch/final 503, reads still work, Slack is not polled.
  writeCfg({...config, enabled: false});
  await stopSvc(); await startSvc();
  const c0 = await slackCalls(), n0 = (await gasEvents()).accepted.length; await sleep(5000); const c1 = await slackCalls();
  const r7 = {watch: (await gas('POST', `/rooms/${ROOM}/watch`, watchBody)).status, read: (await get(ROOM, viewer(ROOM, now() + 300))).status, slack_calls_in_5s: c1 - c0};
  check('F7_rollback_enabled_false', r7.watch === 503 && r7.read === 200 && r7.slack_calls_in_5s === 0 && (await gasEvents()).accepted.length === n0, r7);

  // F8 06 dry-run → --apply --snapshot-dir (collector stopped) → --rollback, byte-identical.
  await stopSvc(); // collector for this room stopped (RUNBOOK: stop the watch first)
  await ctl(SLACK, 'post', {ts: ts(6), thread_ts: THREAD, text: 'm6'});
  const file = path.join(dataDir, `${ROOM}.jsonl`), before = fs.readFileSync(file);
  const mig = apply => migrate({dir: dataDir, room_id: ROOM, channel_id: CH, thread_ts: THREAD, apply, snapshotDir: apply ? snapDir : null,
    slackReplies: slackWebReplies(slackToken, fetch, SLACK), authorOf: authorResolver(config.authors)});
  const dry = await mig(false), unchangedByDry = Buffer.compare(before, fs.readFileSync(file)) === 0;
  const app = await mig(true), again = await mig(false);
  const rb = rollback({dir: dataDir, manifest: path.join(snapDir, app.snapshot)});
  const restored = Buffer.compare(before, fs.readFileSync(file)) === 0;
  check('F8_migrate_dryrun_apply_rollback', dry.ok && dry.applied > 0 && unchangedByDry && app.applied === dry.applied && again.applied === 0 && restored,
    {dry_applied: dry.applied, apply_applied: app.applied, rerun_applied: again.applied, rollback: rb.ok ?? rb, restored});

  // F9 no secret in the service log.
  const logText = fs.readFileSync(logFile, 'utf8');
  check('F9_no_secret_in_log', !logText.includes(secret) && !logText.includes(slackToken) && !/xox[bp]-/.test(logText), {log_lines: logText.split('\n').length - 1});
} catch (e) {
  results.error = {ok: false, error: e.message};
} finally {
  if (svc) await stopSvc().catch(() => {});
  for (const k of kids) if (k.exitCode === null) k.kill('SIGTERM');
  if (!process.argv.includes('--keep')) fs.rmSync(dir, {recursive: true, force: true});
}
const pass = Object.values(results).every(r => r.ok);
console.log(JSON.stringify({pass, passed: Object.values(results).filter(r => r.ok).length, total: Object.keys(results).length, results}, null, 1));
process.exitCode = pass ? 0 : 1;
