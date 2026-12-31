import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomBytes, createHash, createHmac} from 'node:crypto';
import {sign} from '../prototype/ze-group/auth.mjs';
import {createService, loadConfig} from '../prototype/ze-group/service.mjs';
import {STOP_AFTER_FINAL_MS} from '../prototype/ze-group/slack-collect.mjs';

const ROOM = 'f4866e1072011faacfadb7f17061e768';
const OTHER = '1'.repeat(32);
const CH = 'C0CTZTZ7421';
const THREAD = '1798426046.126329';
const SECRET = 'x'.repeat(48);
const VIEW = 'v'.repeat(40);
const privDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-svc-')); fs.chmodSync(d, 0o700); return d; };

// Minimal Slack conversations.replies stand-in, served over real HTTP.
function fakeSlack() {
  const state = {messages: [], fail: null, calls: 0, pageSize: 2, oldestSeen: []};
  const srv = http.createServer((req, res) => {
    state.calls += 1;
    const u = new URL(req.url, 'http://x');
    if (req.headers.authorization !== 'Bearer xoxb-test') { res.writeHead(200); return res.end(JSON.stringify({ok: false, error: 'invalid_auth'})); }
    if (state.fail === 429) { res.writeHead(429, {'retry-after': '7'}); return res.end('{}'); }
    if (state.fail === 'error') { res.writeHead(200); return res.end(JSON.stringify({ok: false, error: 'internal'})); }
    if (state.fail === 'partial') { res.writeHead(200); return res.end(JSON.stringify({ok: true, messages: state.messages.slice(0, 1), has_more: true})); }
    const oldest = u.searchParams.get('oldest');
    state.oldestSeen.push(oldest);
    const all = state.messages.filter(m => !oldest || Number(m?.ts) >= Number(oldest) || m?.ts === THREAD);
    const start = Number(u.searchParams.get('cursor') ?? 0);
    const page = all.slice(start, start + state.pageSize);
    const more = start + state.pageSize < all.length;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true, messages: page, has_more: more, response_metadata: {next_cursor: more ? String(start + state.pageSize) : ''}}));
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({state, srv, base: `http://127.0.0.1:${srv.address().port}`})));
}

const smsg = (ts, text, extra = {}) => ({ts, thread_ts: THREAD, user: 'U09RR32GH', text, ...extra});

async function boot({slack, dataDir = privDir(), clock, over = {}, log = () => {}}) {
  const config = {mode: 'test', listenHost: '127.0.0.1', listenPort: 0, dataDir, secretsFile: '/dev/null',
    allowRooms: [ROOM], allowChannels: [CH], slackApiBase: slack.base, pollIntervalMs: 1000, reconcileIntervalMs: 15 * 60 * 1000, enabled: true,
    users: [{user: 'fujiwara', tokenSha256: createHash('sha256').update(VIEW).digest('hex'), rooms: [ROOM]}], authors: {B0MUSE00001: 'muse'}, ...over};
  const svc = createService({config, secrets: {hmacSecret: SECRET, slackToken: 'xoxb-test'}, now: clock.now, log, setTimer: () => 1, clearTimer: () => {}});
  await svc.start();
  return {svc, dataDir, base: `http://127.0.0.1:${svc.port()}`};
}

function gas(base, method, p, obj, clock) {
  const body = obj ? JSON.stringify(obj) : '';
  const timestamp = Math.floor(clock.now() / 1000), nonce = randomBytes(12).toString('hex');
  return fetch(base + p, {method, body: body || undefined, headers: {'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
    'x-ze-signature': sign({secret: SECRET, method, path: p, timestamp, nonce, body}), 'content-type': 'application/json'}});
}
const view = (base, p, token = VIEW) => fetch(base + p, {headers: {authorization: `Bearer ${token}`}});
const clockAt = ms => { const c = {t: ms, now: () => c.t}; return c; };
const watchBody = {room_id: ROOM, channel_id: CH, thread_ts: THREAD};

test('watch → full read over HTTP, paged; browser reads with per-user token only', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent'), smsg('1798426100.000100', 'a'), smsg('1798426200.000100', 'b', {bot_id: 'B0MUSE00001'})];
  const clock = clockAt(1798426300000);
  const logs = [];
  const {svc, base} = await boot({slack, clock, log: o => logs.push(o)});
  try {
    const r = await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.reconcile, {ok: true, head_seq: 3});
    assert.equal(slack.state.calls, 2, 'two pages');
    const page = await (await view(base, `/rooms/${ROOM}/messages?after_seq=0`)).json();
    assert.deepEqual(page.messages.map(m => [m.seq, m.author, m.body]), [[1, 'user', 'parent'], [2, 'user', 'a'], [3, 'muse', 'b']]);
    assert.equal((await view(base, `/rooms/${ROOM}/messages`, 'w'.repeat(40))).status, 401);
    // Logs never carry bodies or tokens.
    assert.ok(!JSON.stringify(logs).includes('parent') && !JSON.stringify(logs).includes('xoxb'));
    const h = await (await fetch(base + '/healthz')).json();
    assert.deepEqual(h, {ok: true, mode: 'test', enabled: true, slack: true, watches: 1, gas_notify_pending: null});
  } finally { await svc.stop(); slack.srv.close(); }
});

test('isolation: other rooms, channels and unsigned control calls are refused', async () => {
  const slack = await fakeSlack();
  const clock = clockAt(1798426300000);
  const {svc, base} = await boot({slack, clock});
  try {
    assert.equal((await gas(base, 'POST', `/rooms/${OTHER}/watch`, {...watchBody, room_id: OTHER}, clock)).status, 404);
    assert.equal((await gas(base, 'GET', `/rooms/${OTHER}/messages`, null, clock)).status, 404);
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, {...watchBody, channel_id: 'C0000000000'}, clock)).status, 400);
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, {...watchBody, thread_ts: 'x'}, clock)).status, 400);
    assert.equal((await fetch(`${base}/rooms/${ROOM}/watch`, {method: 'POST', body: JSON.stringify(watchBody)})).status, 401);
    assert.equal((await view(base, `/rooms/${ROOM}/watch`)).status, 405);
    assert.equal(slack.state.calls, 0);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('incremental poll uses oldest; 15-min tick does a full read that tombstones deletions', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent'), smsg('1798426100.000100', 'a')];
  const clock = clockAt(1798426300000);
  const {svc, base} = await boot({slack, clock});
  try {
    await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
    slack.state.messages.push(smsg('1798426400.000100', 'c'));
    clock.t += 1000; await svc.tickAll();
    assert.equal(slack.state.oldestSeen.at(-1), '1798426100.000100');
    assert.equal(svc.ledger.head(ROOM), 3);
    // Deleted in Slack: incremental reads cannot see it, the 15-min full read does.
    slack.state.messages.splice(1, 1);
    clock.t += 1000; await svc.tickAll();
    assert.equal(svc.ledger.head(ROOM), 3);
    clock.t += 15 * 60 * 1000; await svc.tickAll();
    const rows = svc.ledger.rowsOf(ROOM);
    assert.ok(rows.find(r => r.slack_ts === '1798426100.000100').deleted_at);
    assert.equal(svc.ledger.head(ROOM), 4);
    // Re-running the same state applies nothing.
    clock.t += 15 * 60 * 1000; await svc.tickAll();
    assert.equal(svc.ledger.head(ROOM), 4);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('429 / error body / partial page: nothing deleted, cursor kept, Retry-After back-off', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent'), smsg('1798426100.000100', 'a')];
  const clock = clockAt(1798426300000);
  const logs = [];
  const {svc, base} = await boot({slack, clock, log: o => logs.push(o)});
  try {
    await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
    slack.state.messages = [smsg(THREAD, 'parent')]; // 'a' looks deleted, but reads fail
    for (const f of [429, 'error', 'partial']) {
      slack.state.fail = f;
      clock.t += 15 * 60 * 1000; await svc.tickAll();
      assert.equal(svc.ledger.head(ROOM), 2, String(f));
    }
    assert.ok(logs.some(l => l.event === 'reconcile' && l.ok === false && l.retry_after === 7));
    // In back-off no Slack call is made until it expires.
    const calls = slack.state.calls;
    await svc.tickAll();
    assert.equal(slack.state.calls, calls);
    slack.state.fail = null;
    clock.t += 30 * 1000; await svc.tickAll();
    assert.ok(svc.ledger.rowsOf(ROOM).find(r => r.slack_ts === '1798426100.000100').deleted_at);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('SSE: head notices with id/retry; reconnect resumes from after_seq without loss or duplication', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent')];
  const clock = clockAt(1798426300000);
  const {svc, base} = await boot({slack, clock});
  try {
    await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
    const ac = new AbortController();
    const res = await fetch(`${base}/rooms/${ROOM}/events`, {headers: {authorization: `Bearer ${VIEW}`}, signal: ac.signal});
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^retry: 3000\nid: 1\nevent: head\ndata: \{"seq":1\}/);
    slack.state.messages.push(smsg('1798426100.000100', 'a'));
    clock.t += 1000; await svc.tickAll();
    assert.match(new TextDecoder().decode((await reader.read()).value), /id: 2\nevent: head/);
    ac.abort();
    // While disconnected, two more arrive; the client resumes with its last seq.
    slack.state.messages.push(smsg('1798426200.000100', 'b'), smsg('1798426300.000100', 'c'));
    clock.t += 1000; await svc.tickAll();
    const page = await (await view(base, `/rooms/${ROOM}/messages?after_seq=2`)).json();
    assert.deepEqual(page.messages.map(m => m.seq), [3, 4]);
    assert.equal(page.has_more, false);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('restart: watches persist, restart does a full read (catches deletions made while down), no duplicates', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent'), smsg('1798426100.000100', 'a'), smsg('1798426200.000100', 'b')];
  const clock = clockAt(1798426300000);
  const dataDir = privDir();
  let {svc, base} = await boot({slack, clock, dataDir});
  await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
  await svc.stop();
  assert.equal((fs.statSync(path.join(dataDir, 'watches.json')).mode & 0o777), 0o600);
  slack.state.messages.splice(2, 1);
  slack.state.messages.push(smsg('1798426400.000100', 'd'));
  ({svc, base} = await boot({slack, clock, dataDir}));
  try {
    const rows = svc.ledger.rowsOf(ROOM);
    assert.equal(rows.length, 4);
    assert.ok(rows.find(r => r.slack_ts === '1798426200.000100').deleted_at);
    assert.equal(new Set(rows.map(r => r.slack_ts)).size, 4);
    const seqs = (await (await view(base, `/rooms/${ROOM}/messages?after_seq=0&limit=200`)).json()).messages.map(m => m.seq);
    assert.deepEqual(seqs, [1, 2, 4, 5]); // b tombstoned (4), d created (5); ascending, no gaps in the ledger
    assert.equal(svc.ledger.head(ROOM), 5);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('final: full read before final, watching stops 15 min later after one last full read', async () => {
  const slack = await fakeSlack();
  slack.state.messages = [smsg(THREAD, 'parent')];
  const clock = clockAt(1798426300000);
  const dataDir = privDir();
  const {svc, base} = await boot({slack, clock, dataDir});
  try {
    await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock);
    slack.state.messages.push(smsg('1798426100.000100', 'answer'));
    const f = await (await gas(base, 'POST', `/rooms/${ROOM}/final`, watchBody, clock)).json();
    assert.equal(f.reconcile.head_seq, 2, 'final saw the answer');
    slack.state.messages.push(smsg('1798426200.000100', 'late'));
    clock.t += STOP_AFTER_FINAL_MS + 1; await svc.tickAll();
    assert.equal(svc.ledger.head(ROOM), 3, 'last full read before stopping');
    const calls = slack.state.calls;
    clock.t += 60 * 60 * 1000; await svc.tickAll();
    assert.equal(slack.state.calls, calls, 'stopped: no more Slack reads');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'watches.json'), 'utf8'))[0].stopped, true);
    assert.equal((await (await fetch(base + '/healthz')).json()).watches, 0);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('rollback switch: enabled=false keeps reads but refuses watch (GAS path stays in charge)', async () => {
  const slack = await fakeSlack();
  const clock = clockAt(1798426300000);
  const {svc, base} = await boot({slack, clock, over: {enabled: false}});
  try {
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock)).status, 503);
    assert.equal((await view(base, `/rooms/${ROOM}/messages`)).status, 200);
    assert.equal(slack.state.calls, 0);
  } finally { await svc.stop(); slack.srv.close(); }
});

test('loadConfig: private config and secrets required, isolation lists required', () => {
  const d = privDir();
  const sec = path.join(d, 'secrets.json'); fs.writeFileSync(sec, JSON.stringify({hmacSecret: SECRET}), {mode: 0o600});
  const cfg = path.join(d, 'config.json');
  const base = {mode: 'staging', listenPort: 18931, dataDir: d, secretsFile: sec, allowRooms: [ROOM], allowChannels: [CH]};
  fs.writeFileSync(cfg, JSON.stringify(base), {mode: 0o600});
  const {config, secrets} = loadConfig(cfg);
  assert.equal(config.reconcileIntervalMs, 900000);
  assert.equal(secrets.slackToken, null);
  for (const bad of [{allowRooms: []}, {allowDynamicRooms:'true'}, {allowChannels: ['general']}, {listenPort: 80}, {mode: ''}]) {
    fs.writeFileSync(cfg, JSON.stringify({...base, ...bad}));
    assert.throws(() => loadConfig(cfg), undefined, JSON.stringify(bad));
  }
  fs.chmodSync(cfg, 0o644);
  assert.throws(() => loadConfig(cfg), /group\/world/);
  fs.chmodSync(cfg, 0o600); fs.writeFileSync(cfg, JSON.stringify(base)); fs.chmodSync(sec, 0o644);
  assert.throws(() => loadConfig(cfg), /secrets file/);
});

test('no Slack token: service still serves reads, watch is 503', async () => {
  const d = privDir();
  const clock = clockAt(1798426300000);
  const svc = createService({config: {mode: 't', listenHost: '127.0.0.1', listenPort: 0, dataDir: d, allowRooms: [ROOM], allowChannels: [CH], enabled: true,
    pollIntervalMs: 1000, reconcileIntervalMs: 1000, slackApiBase: 'http://127.0.0.1:9', users: []}, secrets: {hmacSecret: SECRET, slackToken: null}, now: clock.now});
  await svc.start();
  try {
    const base = `http://127.0.0.1:${svc.port()}`;
    assert.equal((await gas(base, 'POST', `/rooms/${ROOM}/watch`, watchBody, clock)).status, 503);
    assert.equal((await (await fetch(base + '/healthz')).json()).slack, false);
  } finally { await svc.stop(); }
});

test('full reconciliation conflicts/invalid rows fail watch, final and stop without cursor advance', async () => {
  const slack=await fakeSlack(), clock=clockAt(1798426300000), logs=[];
  const marker='[/ai-group:reply:'+ROOM+':message-00000001:duet:1798426000.000001]';
  const root=smsg(THREAD,'/ai グループ: synthetic\n\n[/ai-group:root:'+ROOM+']',{bot_id:'BOWNER'});
  const a=smsg('1798426100.000100','【Duet】synthetic message\n\n'+marker,{bot_id:'BOWNER'});
  const b=smsg('1798426200.000100','【Duet】synthetic message\n\n'+marker,{bot_id:'BOWNER'});
  slack.state.messages=[root,a,b];
  const {svc,base,dataDir}=await boot({slack,clock,over:{authors:{BOWNER:'user'}},log:o=>logs.push(o)});
  const state=()=>JSON.parse(fs.readFileSync(path.join(dataDir,'watches.json'),'utf8'))[0];
  const call=what=>gas(base,'POST',`/rooms/${ROOM}/${what}`,watchBody,clock);
  try {
    assert.equal((await call('watch')).status,409);
    assert.equal(svc.ledger.head(ROOM),0);
    const n=slack.state.calls;
    clock.t+=500; await svc.tickAll();
    assert.equal(slack.state.calls,n,'no poll during failed full-read backoff');
    slack.state.messages=[root,a]; clock.t+=500; await svc.tickAll();
    assert.equal(slack.state.oldestSeen.at(-1),null,'retry is a full read');
    assert.equal(svc.ledger.head(ROOM),1);
    slack.state.messages=[root,a,{ts:'invalid'}];
    assert.equal((await call('final')).status,409);
    assert.equal(state().finalAt,null,'invalid read cannot finalize');
    slack.state.fail='error';
    assert.equal((await call('watch')).status,503);
    assert.equal((await call('final')).status,503);
    assert.equal(state().finalAt,null,'unavailable Slack cannot finalize');
    slack.state.fail=null; slack.state.messages=[root,a];
    assert.equal((await call('final')).status,200);
    assert.ok(state().finalAt);
    slack.state.messages=[root,a,b];
    clock.t+=STOP_AFTER_FINAL_MS+1; await svc.tickAll();
    assert.equal(state().stopped,false,'conflict cannot stop');
    assert.equal(svc.ledger.head(ROOM),1);
    slack.state.messages=[root,a];
    clock.t+=1000; await svc.tickAll();
    assert.equal(state().stopped,true,'stops only after a good full read');
    assert.ok(logs.some(l=>l.event==='reconcile'&&l.why==='watch'&&!l.ok&&l.conflict===1));
    assert.ok(logs.some(l=>l.event==='reconcile'&&l.why==='final'&&!l.ok&&l.invalid===1));
    assert.ok(logs.some(l=>l.event==='reconcile'&&l.why==='stop'&&!l.ok&&l.conflict===1));
    assert.ok(!JSON.stringify(logs).includes('synthetic message'));
  } finally {await svc.stop(); slack.srv.close();}
});

// All-room mode: a new signed watch may prove and bind its own managed
// Slack root, but neither a bearer nor a raw room ID authorizes access.
const dynamicToken = (room, clock) => {
  const exp = Math.floor(clock.now()/1000)+600;
  const p = Buffer.from(JSON.stringify({v:1,room,exp})).toString('base64url');
  return p + '.' + createHmac('sha256',SECRET).update(`viewer\n${room}\n${exp}`).digest('hex');
};
test('dynamic registration requires signed GAS, allowed channel and exact mapped root; persists and restores', async () => {
  const slack = await fakeSlack(), clock = clockAt(1798426300000), dataDir = privDir();
  const mappedRoot = smsg(THREAD,'/ai グループ: synthetic\n\n[/ai-group:root:'+OTHER+']',{bot_id:'BOWNER'});
  const reply = smsg('1798426100.000101','hello');
  const over = {allowDynamicRooms:true,authors:{BOWNER:'user'}};
  const b = await boot({slack,clock,dataDir,over});
  const input = {...watchBody,room_id:OTHER};
  const p = `/rooms/${OTHER}/watch`;
  let second, off, third;
  try {
    assert.equal((await view(b.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,404);
    assert.equal((await fetch(b.base+p,{method:'POST',body:JSON.stringify(input)})).status,404);
    assert.equal((await gas(b.base,'POST',p,{...input,channel_id:'C0000000000'},clock)).status,400);
    assert.equal((await gas(b.base,'POST',`/rooms/${OTHER}/final`,input,clock)).status,404);
    assert.equal(slack.state.calls,0);
    slack.state.messages=[{...mappedRoot,bot_id:'UNMAPPED'},reply];
    assert.equal((await gas(b.base,'POST',p,input,clock)).status,409);
    assert.equal((await view(b.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,404);
    slack.state.messages=[{...mappedRoot,text:mappedRoot.text.replace(OTHER,ROOM)},reply];
    assert.equal((await gas(b.base,'POST',p,input,clock)).status,409);
    slack.state.messages=[mappedRoot,null];
    assert.equal((await gas(b.base,'POST',p,input,clock)).status,409);
    slack.state.messages=[mappedRoot, {...reply,thread_ts:'1798426045.126329'}];
    assert.equal((await gas(b.base,'POST',p,input,clock)).status,409);
    slack.state.messages=[mappedRoot,reply]; slack.state.fail='partial';
    assert.equal((await gas(b.base,'POST',p,input,clock)).status,503);
    assert.equal((await view(b.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,404);
    slack.state.fail=null;
    const r=await gas(b.base,'POST',p,input,clock); assert.equal(r.status,200);
    assert.equal((await r.json()).reconcile.head_seq,1);
    const records=JSON.parse(fs.readFileSync(path.join(dataDir,'watches.json'),'utf8'));
    assert.deepEqual(records.map(w=>[w.room_id,w.channel_id,w.thread_ts,w.registered]),[[OTHER,CH,THREAD,true]]);
    const visible=await view(b.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock));
    assert.equal(visible.status,200); assert.deepEqual((await visible.json()).messages.map(m=>m.body),['hello']);
    assert.equal((await view(b.base,`/rooms/${OTHER}/messages`,dynamicToken(ROOM,clock))).status,403);
    assert.equal((await view(b.base,`/rooms/${OTHER}/messages`,VIEW)).status,403);
    assert.equal((await gas(b.base,'POST',p,{...input,thread_ts:'1798426045.126329'},clock)).status,409);
    assert.equal((await gas(b.base,'POST',`/rooms/${OTHER}/messages`,{room_id:OTHER,channel_id:'C0000000000',thread_ts:THREAD},clock)).status,400);
    assert.equal((await gas(b.base,'POST',`/rooms/${OTHER}/final`,input,clock)).status,200);
    await b.svc.stop();
    second=await boot({slack,clock,dataDir,over});
    assert.equal((await view(second.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,200);
    await second.svc.stop();
    off=await boot({slack,clock,dataDir,over:{...over,allowDynamicRooms:false}});
    assert.equal((await view(off.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,404);
    assert.equal((await gas(off.base,'POST',p,input,clock)).status,404);
    await off.svc.stop();
    third=await boot({slack,clock,dataDir,over});
    assert.equal((await view(third.base,`/rooms/${OTHER}/messages`,dynamicToken(OTHER,clock))).status,200);
  } finally {
    await Promise.allSettled([b.svc,second?.svc,off?.svc,third?.svc].filter(Boolean).map(s=>s.stop()));
    slack.srv.close();
  }
});
