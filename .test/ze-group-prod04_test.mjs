// 04 production prep: GAS viewer token (ai-gas #71), CORS, ze→GAS signed metadata callback
// with retry, origin-aware reconcile (GAS rows are not tombstoned by absence), response id,
// re-watch after final, production config checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHmac, createHash, randomBytes} from 'node:crypto';
import {sign, createViewerVerifier} from '../prototype/ze-group/auth.mjs';
import {createService, loadConfig} from '../prototype/ze-group/service.mjs';
import {createGasNotifier, signCallback} from '../prototype/ze-group/gas-notify.mjs';
import {openLedger} from '../prototype/ze-group/ledger.mjs';
import {reconcile} from '../prototype/ze-group/migrate.mjs';

const ROOM = 'f4866e1072011faacfadb7f17061e768';
const OTHER = '1'.repeat(32);
const CH = 'C0CTZTZ7421';
const THREAD = '1798426046.126329';
const SECRET = 'x'.repeat(48);
const ORIGIN = 'https://freddiefujiwara.com';
const T0 = Date.parse('2026-12-29T00:30:00Z');
const privDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-p04-')); fs.chmodSync(d, 0o700); return d; };
const hex = (k, s) => createHmac('sha256', k).update(s).digest('hex');
const sha = s => createHash('sha256').update(s).digest('hex');
const clockAt = ms => { const c = {t: ms, now: () => c.t}; return c; };

// Same construction as ai-gas #71 zeViewerToken.
function viewerToken(room, exp, secret = SECRET) {
  return Buffer.from(JSON.stringify({v: 1, room, exp})).toString('base64url') + '.' + hex(secret, `viewer\n${room}\n${exp}`);
}

// Same check as ai-gas #71 verifyZeCallback (signature part).
function gasVerify(body, secret = SECRET) {
  return body.action === 'ze_group_callback' &&
    hex(secret, ['POST', 'ze_group_callback', String(body.timestamp), body.nonce, sha(body.event_json)].join('\n')) === body.signature;
}

function fakeGas() {
  const state = {calls: [], fail: 0};
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      const body = JSON.parse(b); state.calls.push(body);
      if (state.fail > 0) { state.fail -= 1; res.writeHead(500); return res.end('{}'); }
      res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify({ok: gasVerify(body)}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({state, srv, url: `http://127.0.0.1:${srv.address().port}/exec`})));
}

function fakeSlack(messages) {
  const srv = http.createServer((req, res) => { res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify({ok: true, messages: messages(), has_more: false})); });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, base: `http://127.0.0.1:${srv.address().port}`})));
}

async function boot({clock, over = {}, slackMessages = () => [{ts: THREAD, user: 'U1', text: 'root'}]}) {
  const slack = await fakeSlack(slackMessages);
  const config = {mode: 'test', listenHost: '127.0.0.1', listenPort: 0, dataDir: privDir(), secretsFile: '/dev/null',
    allowRooms: [ROOM], allowChannels: [CH], slackApiBase: slack.base, pollIntervalMs: 1000, reconcileIntervalMs: 15 * 60 * 1000, enabled: true,
    users: [], authors: {}, allowOrigins: [ORIGIN], ...over};
  const svc = createService({config, secrets: {hmacSecret: SECRET, slackToken: 'xoxb-test'}, now: clock.now, setTimer: () => 1, clearTimer: () => {}});
  await svc.start();
  return {svc, slack, base: `http://127.0.0.1:${svc.port()}`, close: async () => { await svc.stop(); slack.srv.close(); }};
}

function gas(base, method, p, obj, clock) {
  const body = obj ? JSON.stringify(obj) : '';
  const timestamp = Math.floor(clock.now() / 1000), nonce = randomBytes(12).toString('hex');
  return fetch(base + p, {method, body: body || undefined, headers: {'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
    'x-ze-signature': sign({secret: SECRET, method, path: p, timestamp, nonce, body}), 'content-type': 'application/json'}});
}
const bearer = (base, p, token, extra = {}) => fetch(base + p, {headers: {authorization: `Bearer ${token}`, ...extra}});

test('viewer token (#71): own room ok; other room 403; expired, far-future, tampered 401; read-only', async () => {
  const clock = clockAt(T0);
  const {base, close} = await boot({clock});
  try {
    const exp = Math.floor(T0 / 1000) + 600;
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, exp))).status, 200);
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(OTHER, exp))).status, 403, 'token for another room');
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, Math.floor(T0 / 1000) - 1))).status, 401, 'expired');
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, Math.floor(T0 / 1000) + 3600))).status, 401, 'beyond 10 min + skew');
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, exp, 'y'.repeat(48)))).status, 401, 'other secret');
    const good = viewerToken(ROOM, exp), [, s] = good.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({v: 1, room: ROOM, exp: exp + 60})).toString('base64url') + '.' + s;
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, forgedPayload)).status, 401, 'payload changed');
    assert.equal((await bearer(base, `/rooms/${ROOM}/messages`, good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'))).status, 401, 'signature changed');
    const post = await fetch(`${base}/rooms/${ROOM}/messages`, {method: 'POST', headers: {authorization: `Bearer ${good}`}, body: '{}'});
    assert.equal(post.status, 403, 'viewer cannot write');
    const ac = new AbortController();
    const ev = await bearer(base, `/rooms/${ROOM}/events`, good, {}); // fetch-stream SSE with header
    assert.equal(ev.status, 200); assert.match(ev.headers.get('content-type'), /event-stream/);
    await ev.body.cancel(); ac.abort();
  } finally { await close(); }
});

test('viewer verifier unit: malformed input is not a viewer token', () => {
  const v = createViewerVerifier({secret: SECRET, now: () => T0});
  assert.equal(v('abc', ROOM), null);
  assert.equal(v('a'.repeat(20) + '.' + 'f'.repeat(64), ROOM).status, 401);
});

test('CORS: allowed origin preflight 204 (GET + Authorization only); others refused; ACAO only for allowed', async () => {
  const clock = clockAt(T0);
  const {base, close} = await boot({clock});
  try {
    const pre = (origin, method = 'GET', headers = 'authorization', p = `/rooms/${ROOM}/messages`) => fetch(base + p, {method: 'OPTIONS',
      headers: {origin, 'access-control-request-method': method, 'access-control-request-headers': headers}});
    const ok = await pre(ORIGIN);
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(ok.headers.get('access-control-allow-methods'), 'GET');
    assert.equal(ok.headers.get('access-control-allow-credentials'), null);
    assert.equal((await pre('https://evil.example')).status, 403);
    assert.equal((await pre(ORIGIN, 'POST')).status, 403);
    assert.equal((await pre(ORIGIN, 'GET', 'authorization, x-ze-signature')).status, 403);
    assert.equal((await pre(ORIGIN, 'GET', 'authorization', `/rooms/${ROOM}/watch`)).status, 403);
    assert.equal((await pre(ORIGIN, 'GET', 'authorization', `/rooms/${OTHER}/messages`)).status, 403);
    const exp = Math.floor(T0 / 1000) + 600;
    const r1 = await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, exp), {origin: ORIGIN});
    assert.equal(r1.headers.get('access-control-allow-origin'), ORIGIN);
    const r2 = await bearer(base, `/rooms/${ROOM}/messages`, viewerToken(ROOM, exp), {origin: 'https://evil.example'});
    assert.equal(r2.headers.get('access-control-allow-origin'), null);
  } finally { await close(); }
});

test('POST messages reply carries the stored client_message_id (slack: id when collection came first)', async () => {
  const clock = clockAt(T0);
  const {base, close} = await boot({clock});
  try {
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, {room_id: ROOM, channel_id: CH, thread_ts: THREAD}, clock)).status, 200);
    const r = await gas(base, 'POST', `/rooms/${ROOM}/messages`, {room_id: ROOM, channel_id: CH, slack_ts: THREAD, thread_ts: null,
      client_message_id: 'gas-00000001', author: 'user', body: 'root', created_at: new Date(Number(THREAD) * 1000).toISOString()}, clock);
    const j = await r.json();
    assert.equal(j.client_message_id, `slack:${CH}:${THREAD}`);
    assert.equal('body' in j, false);
    const d = await gas(base, 'POST', `/rooms/${ROOM}/delivery`, {room_id: ROOM, client_message_id: j.client_message_id, delivery: 'sent'}, clock);
    assert.equal(d.status, 200, 'delivery with the returned id works (no 404)');
  } finally { await close(); }
});

test('origin contract: absent GAS rows are kept; absent Slack rows and explicit Slack deletions are tombstoned', () => {
  const l = openLedger(privDir());
  const at = '2026-12-29T00:00:00.000Z';
  const row = (ts, id) => ({room_id: ROOM, channel_id: CH, slack_ts: ts, thread_ts: ts === THREAD ? null : THREAD, client_message_id: id, author: 'user', body: 'b' + ts, created_at: new Date(Number(ts) * 1000).toISOString()});
  const tsA = '1798426100.000001', tsB = '1798426100.000002', tsC = '1798426100.000003';
  l.upsert(row(THREAD, `slack:${CH}:${THREAD}`));
  l.upsert(row(tsA, 'gas-0000000A')); // GAS-origin, not visible in Slack read
  l.upsert(row(tsB, `slack:${CH}:${tsB}`)); // Slack-origin, now gone from Slack
  l.upsert(row(tsC, 'gas-0000000C')); // GAS-origin, Slack says deleted explicitly
  const c = reconcile({ledger: l, room_id: ROOM, channel_id: CH, thread_ts: THREAD, authorOf: () => 'user', observedAt: () => at,
    messages: [{ts: THREAD, user: 'U1', text: 'b' + THREAD}, {ts: tsC, thread_ts: THREAD, user: 'U1', subtype: 'tombstone', text: ''}]});
  const rows = new Map(l.rowsOf(ROOM).map(r => [r.slack_ts, r]));
  assert.equal(rows.get(tsA).deleted_at, null, 'GAS row kept');
  assert.equal(rows.get(tsA).body, 'b' + tsA);
  assert.equal(rows.get(tsB).deleted_at, at, 'true Slack deletion kept as tombstone');
  assert.equal(rows.get(tsC).deleted_at, at, 'explicit Slack deletion of a GAS row is honoured');
  assert.equal(c.kept_gas, 1); assert.equal(c.delete, 2);
});

test('notifier: signed body verifies with the #71 rule; metadata only; coalesces; retries with back-off', async () => {
  const g = await fakeGas();
  const clock = clockAt(T0);
  try {
    const n = createGasNotifier({url: g.url, secret: SECRET, now: clock.now, baseDelayMs: 1000});
    n.head(ROOM, 3); n.head(ROOM, 5); n.head(ROOM, 4);
    g.state.fail = 1;
    let r = await n.flush();
    assert.deepEqual([r.sent, r.failed, r.pending], [0, 1, 1]);
    r = await n.flush(); assert.equal(r.sent + r.failed, 0, 'not due yet (back-off)');
    clock.t += 1000;
    r = await n.flush(); assert.deepEqual([r.sent, r.pending], [1, 0]);
    assert.equal(g.state.calls.length, 2);
    for (const b of g.state.calls) {
      assert.ok(gasVerify(b));
      assert.deepEqual(JSON.parse(b.event_json), {type: 'head', room_id: ROOM, head_seq: 5});
    }
    assert.notEqual(g.state.calls[0].nonce, g.state.calls[1].nonce, 'fresh nonce per attempt');
    const b = signCallback({secret: SECRET, event: {type: 'final', room_id: ROOM, head_seq: 1}, timestamp: 1, nonce: 'n'.repeat(16)});
    assert.equal(gasVerify(b, 'z'.repeat(48)), false);
    assert.throws(() => createGasNotifier({url: 'http://example.com/x', secret: SECRET}), /url/);
  } finally { g.srv.close(); }
});

test('service: head and final reach GAS signed; re-watch after final revives the watch', async () => {
  const g = await fakeGas();
  const clock = clockAt(T0);
  const {svc, base, close} = await boot({clock, over: {gasCallbackUrl: g.url}});
  try {
    const wb = {room_id: ROOM, channel_id: CH, thread_ts: THREAD};
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, wb, clock)).status, 200);
    await svc.notifier.flush();
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/final`, wb, clock)).status, 200);
    await svc.notifier.flush();
    const events = g.state.calls.map(c => JSON.parse(c.event_json));
    assert.ok(g.state.calls.every(c => gasVerify(c)));
    assert.ok(events.some(e => e.type === 'head' && e.head_seq === 1));
    assert.ok(events.some(e => e.type === 'final' && e.head_seq === 1));
    assert.ok(g.state.calls.every(c => !c.event_json.includes('root')), 'no body to GAS');
    clock.t += 16 * 60 * 1000;
    await svc.tickAll();
    assert.equal((await (await fetch(`${base}/healthz`)).json()).watches, 0, 'stopped after final + 15 min');
    const again = await (await gas(base, 'POST', `/rooms/${ROOM}/watch`, wb, clock)).json();
    assert.equal(again.watching, true, 're-watch revives');
    assert.equal((await (await fetch(`${base}/healthz`)).json()).watches, 1);
  } finally { await close(); g.srv.close(); }
});

test('restart restores a stopped final, but only for permitted watches and when enabled', async () => {
  const g = await fakeGas();
  const clock = clockAt(T0), dataDir = privDir();
  const over = {gasCallbackUrl: g.url, dataDir};
  try {
    const first = await boot({clock, over});
    try {
      const wb = {room_id: ROOM, channel_id: CH, thread_ts: THREAD};
      assert.equal((await gas(first.base, 'POST', `/rooms/${ROOM}/watch`, wb, clock)).status, 200);
      await first.svc.notifier.flush();
      g.state.fail = 10;
      assert.equal((await gas(first.base, 'POST', `/rooms/${ROOM}/final`, wb, clock)).status, 200);
      await first.svc.notifier.flush();
      assert.equal(first.svc.notifier.pending(), 1);
      clock.t += 16 * 60 * 1000;
      await first.svc.tickAll();
      assert.equal((await (await fetch(first.base + '/healthz')).json()).watches, 0);
    } finally { await first.close(); }
    const file = path.join(dataDir, 'watches.json');
    const watches = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify([...watches, {...watches[0], room_id: OTHER}]));
    g.state.fail = 0;
    g.state.calls.length = 0;
    const disabled = await boot({clock, over: {...over, enabled: false}});
    try {
      await disabled.svc.notifier.flush();
      assert.equal(g.state.calls.length, 0);
    } finally { await disabled.close(); }
    const restored = await boot({clock, over});
    try {
      await restored.svc.notifier.flush();
      assert.equal(restored.svc.notifier.pending(), 0);
      assert.equal((await (await fetch(restored.base + '/healthz')).json()).watches, 0);
      assert.equal(g.state.calls.length, 1);
      assert.ok(gasVerify(g.state.calls[0]));
      assert.deepEqual(JSON.parse(g.state.calls[0].event_json), {type: 'final', room_id: ROOM, head_seq: 1});
    } finally { await restored.close(); }
  } finally { g.srv.close(); fs.rmSync(dataDir, {recursive: true, force: true}); }
});

test('loadConfig: production needs authors and gasCallbackUrl; origins must be https', () => {
  const d = privDir();
  const secrets = path.join(d, 's.json'); fs.writeFileSync(secrets, JSON.stringify({hmacSecret: SECRET}), {mode: 0o600});
  const base = {mode: 'production', listenPort: 18921, allowRooms: [ROOM], allowChannels: [CH], dataDir: d, secretsFile: secrets,
    authors: {B0MUSE00001: 'muse'}, gasCallbackUrl: 'https://script.google.com/macros/s/x/exec', allowOrigins: [ORIGIN]};
  const write = o => { const f = path.join(d, `c${Math.random()}.json`); fs.writeFileSync(f, JSON.stringify(o), {mode: 0o600}); return f; };
  assert.equal(loadConfig(write(base)).config.mode, 'production');
  assert.throws(() => loadConfig(write({...base, authors: {}})), /authors/);
  assert.throws(() => loadConfig(write({...base, gasCallbackUrl: undefined})), /gasCallbackUrl/);
  assert.throws(() => loadConfig(write({...base, gasCallbackUrl: 'http://example.com/x'})), /gasCallbackUrl/);
  assert.throws(() => loadConfig(write({...base, allowOrigins: ['http://freddiefujiwara.com']})), /allowOrigins/);
  assert.throws(() => loadConfig(write({...base, allowOrigins: ['*']})), /allowOrigins/);
});

test('HTTP shared relay: watch, signed GAS POST+delivery, incremental agent reply and explicit deletion', async () => {
  const clock = clockAt(T0);
  const shared = {bot_id:'BOWNER', user:'UOWNER'};
  const tsA = '1798426100.000001', tsB = '1798426100.000002';
  const markerA = 'reply:' + ROOM + ':message-00000001:instinct:1798426000.000001';
  const markerB = 'reply:' + ROOM + ':message-00000001:muse:1798426000.000002';
  const managedRoot = {ts: THREAD, ...shared, text: '/ai グループ: synthetic\n\n[/ai-group:root:' + ROOM + ']'};
  const a = {ts:tsA, thread_ts:THREAD, ...shared, text:'【Instinct】&lt;hello&gt;\n\n[/ai-group:' + markerA + ']'};
  const b = {ts:tsB, thread_ts:THREAD, ...shared, text:'【Muse】world\n\n[/ai-group:' + markerB + ']'};
  let messages = [managedRoot, a];
  const g = await fakeGas();
  const {svc,base,close} = await boot({clock, over:{authors:{BOWNER:'user'},gasCallbackUrl:g.url}, slackMessages:() => messages});
  try {
    const wb = {room_id:ROOM, channel_id:CH, thread_ts:THREAD};
    const w = await (await gas(base,'POST',`/rooms/${ROOM}/watch`,wb,clock)).json();
    assert.equal(w.reconcile.head_seq,1);
    const payload = {...wb, slack_ts: tsA, client_message_id:'gas:' + markerA.slice(6), author:'instinct', body:'<hello>', attachments:[], created_at:new Date(Number(tsA)*1000).toISOString(), marker:markerA, delivery:'final'};
    const r = await gas(base,'POST',`/rooms/${ROOM}/messages`,payload,clock);
    assert.equal(r.status,200);
    const j = await r.json();
    assert.equal(j.client_message_id,`slack:${CH}:${tsA}`);
    assert.equal('body' in j,false);
    assert.equal((await gas(base,'POST',`/rooms/${ROOM}/delivery`,{room_id:ROOM, client_message_id:j.client_message_id, marker:markerA, delivery:'final'},clock)).status,200);
    messages=[managedRoot,a,b];
    clock.t += 2000;
    await svc.tickAll();
    const get = async () => (await (await bearer(base,`/rooms/${ROOM}/messages`,viewerToken(ROOM,Math.floor(clock.t/1000)+600))).json()).messages;
    assert.deepEqual((await get()).map(x=>[x.author,x.body]),[['instinct','<hello>'],['muse','world']]);
    messages=[managedRoot,a,{ts:tsB,thread_ts:THREAD,subtype:'tombstone'}];
    clock.t += 2000;
    await svc.tickAll();
    const rows = await get();
    assert.equal(rows.at(-1).author,'muse');
    assert.ok(rows.at(-1).deleted_at);
    await svc.notifier.flush();
    assert.ok(g.state.calls.every(c => gasVerify(c)));
    assert.ok(g.state.calls.every(c => !c.event_json.includes('hello')));
  } finally { await close(); g.srv.close(); }
});
