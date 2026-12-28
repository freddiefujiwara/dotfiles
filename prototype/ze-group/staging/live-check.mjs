#!/usr/bin/env node
// Live check against a running staging instance (systemd) + fake-slack. Prints counts/verdicts only.
//   node live-check.mjs <config.json> <viewer-token-file> <phase>
// phases: seed | poll | sse | after-restart | fail | final
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {sign} from '../auth.mjs';
import {loadConfig} from '../service.mjs';

const [cfgFile, tokenFile, phase] = process.argv.slice(2);
const {config, secrets} = loadConfig(cfgFile);
const view = fs.readFileSync(tokenFile, 'utf8').trim();
const ROOM = config.allowRooms[0], CH = config.allowChannels[0], THREAD = '1798450000.000100';
const ZE = `http://127.0.0.1:${config.listenPort}`, SLACK = config.slackApiBase;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ctl = (p, b) => fetch(`${SLACK}/_ctl/${p}`, {method: 'POST', body: JSON.stringify(b ?? {})}).then(r => r.json());
async function gas(method, p, obj) {
  const body = obj ? JSON.stringify(obj) : '';
  const timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString('hex');
  const r = await fetch(ZE + p, {method, body: body || undefined, headers: {'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
    'x-ze-signature': sign({secret: secrets.hmacSecret, method, path: p, timestamp, nonce, body})}});
  return {status: r.status, json: await r.json()};
}
const list = async (after = 0) => (await fetch(`${ZE}/rooms/${ROOM}/messages?after_seq=${after}&limit=200`, {headers: {authorization: `Bearer ${view}`}})).json();
const summary = async () => { const l = await list(); const ts = l.messages.map(m => m.slack_ts);
  return {head_seq: l.head_seq, rows: l.messages.length, deleted: l.messages.filter(m => m.deleted_at).length, dup_ts: ts.length - new Set(ts).size,
    seq_ascending: l.messages.every((m, i, a) => !i || a[i - 1].seq < m.seq)}; };
const out = o => console.log(JSON.stringify({phase, ...o}));
const watchBody = {room_id: ROOM, channel_id: CH, thread_ts: THREAD};

if (phase === 'seed') {
  await ctl('post', {ts: THREAD, text: 'parent'});
  for (let i = 1; i <= 4; i++) await ctl('post', {ts: `179845000${i}.000100`, thread_ts: THREAD, text: `m${i}`, ...(i === 2 ? {bot_id: 'B0STAGEMUSE'} : {})});
  const w = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
  const replay = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
  const unsigned = (await fetch(`${ZE}/rooms/${ROOM}/watch`, {method: 'POST', body: JSON.stringify(watchBody)})).status;
  const other = (await gas('POST', `/rooms/${'0'.repeat(32)}/watch`, {...watchBody, room_id: '0'.repeat(32)})).status;
  out({watch: w.status, reconcile: w.json.reconcile, rewatch_head: replay.json.reconcile?.head_seq, unsigned, other_room: other, ...(await summary())});
} else if (phase === 'poll') {
  const before = (await summary()).head_seq;
  await ctl('post', {ts: '1798450005.000100', thread_ts: THREAD, text: 'm5'});
  await sleep(7000);
  out({head_before: before, ...(await summary())});
} else if (phase === 'sse') {
  const ac = new AbortController();
  const res = await fetch(`${ZE}/rooms/${ROOM}/events`, {headers: {authorization: `Bearer ${view}`}, signal: ac.signal});
  const rd = res.body.getReader(), dec = new TextDecoder();
  const first = dec.decode((await rd.read()).value);
  const lastSeen = Number(/id: (\d+)/.exec(first)[1]);
  await ctl('post', {ts: '1798450006.000100', thread_ts: THREAD, text: 'm6'});
  const t0 = Date.now(); const next = dec.decode((await rd.read()).value); const latency = Date.now() - t0;
  ac.abort();
  // disconnected: two more arrive
  await ctl('post', {ts: '1798450007.000100', thread_ts: THREAD, text: 'm7'});
  await ctl('post', {ts: '1798450008.000100', thread_ts: THREAD, text: 'm8'});
  await sleep(7000);
  const resumedFrom = Number(/id: (\d+)/.exec(next)[1]);
  const page = await list(resumedFrom);
  out({sse_first_id: lastSeen, sse_notice: /event: head/.test(next), notice_wait_ms: latency, resumed_after: resumedFrom,
    resumed_rows: page.messages.map(m => m.seq), has_more: page.has_more, ...(await summary())});
} else if (phase === 'pre-restart') {
  // Changes made while the service is down: delete m3, edit m4, add m9.
  await ctl('delete', {ts: '1798450003.000100'});
  await ctl('edit', {ts: '1798450004.000100', text: 'm4 edited', edited_ts: '1798450100.000100'});
  await ctl('post', {ts: '1798450009.000100', thread_ts: THREAD, text: 'm9'});
  out({ok: true});
} else if (phase === 'after-restart') {
  const l = await list();
  const by = ts => l.messages.find(m => m.slack_ts === ts);
  out({m3_deleted: Boolean(by('1798450003.000100')?.deleted_at), m4_edited: Boolean(by('1798450004.000100')?.edited_at), m9_present: Boolean(by('1798450009.000100')), ...(await summary())});
} else if (phase === 'fail') {
  const before = await summary();
  await ctl('delete', {ts: '1798450005.000100'});
  const res = {};
  for (const mode of [429, 'error', 'partial']) {
    await ctl('fail', {mode});
    const w = await gas('POST', `/rooms/${ROOM}/watch`, watchBody); // forces a full read now
    res[mode] = {reconcile_ok: w.json.reconcile.ok, error: w.json.reconcile.error, head_seq: (await summary()).head_seq};
  }
  await ctl('fail', {mode: null});
  const w = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
  const l = await list();
  out({head_before: before.head_seq, during_failures: res, recovered: w.json.reconcile, m5_deleted_after_recovery: Boolean(l.messages.find(m => m.slack_ts === '1798450005.000100')?.deleted_at)});
} else if (phase === 'final') {
  await ctl('post', {ts: '1798450010.000100', thread_ts: THREAD, text: 'final answer'});
  const f = await gas('POST', `/rooms/${ROOM}/final`, watchBody);
  const h = await (await fetch(`${ZE}/healthz`)).json();
  out({final: f.status, final_reconcile: f.json.reconcile, final_at_set: Boolean(f.json.final_at), health: h, ...(await summary())});
} else {
  throw Error('unknown phase');
}
