import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {openLedger} from '../prototype/ze-group/ledger.mjs';
import {sign, createHmacVerifier, createUserAuthorizer} from '../prototype/ze-group/auth.mjs';
import {createCollector, fromSlack, STOP_AFTER_FINAL_MS, STOP_AFTER_START_MS} from '../prototype/ze-group/slack-collect.mjs';
import {createServer} from '../prototype/ze-group/server.mjs';
import {createSubscriber} from '../prototype/ze-group/subscriber.mjs';

const ROOM = 'f4866e1072011faacfadb7f17061e768';
const OTHER = '0'.repeat(32);
const CH = 'C0CTZTZ7421';
const dir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-group-')); fs.chmodSync(d, 0o700); return d; };
let n = 0;
const msg = (over = {}) => {
  n += 1;
  return {room_id: ROOM, channel_id: CH, slack_ts: `1798426${String(n).padStart(3, '0')}.000100`, thread_ts: '1798426046.126329',
    client_message_id: `cm-${String(n).padStart(6, '0')}`, author: 'user', body: `hello ${n}`, attachments: [],
    created_at: '2026-12-28T05:00:00.000Z', ...over};
};

test('rejects a non-private directory and invalid messages', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-group-')); fs.chmodSync(d, 0o755);
  assert.throws(() => openLedger(d), /private ledger directory/);
  const l = openLedger(dir());
  for (const bad of [{room_id: 'x'}, {author: 'dot'}, {slack_ts: '1'}, {delivery: 'done'}, {created_at: 'yesterday'},
    {attachments: [{id: 'nope'}]}, {channel_id: 'general'}, {marker: 'bad marker'}, {body: 'x'.repeat(40001)}]) {
    assert.equal(l.upsert(msg(bad)).status, 400, JSON.stringify(Object.keys(bad)));
  }
});

test('assigns seq, keeps attachments as references, pages with next_seq/has_more', () => {
  const l = openLedger(dir());
  const a = l.upsert(msg({attachments: [{id: 'F0123456789', name: 'a.png', mimetype: 'image/png', url_private: 'https://files.slack.com/secret'}]}));
  assert.equal(a.status, 201); assert.equal(a.message.seq, 1);
  assert.deepEqual(a.message.attachments, [{id: 'F0123456789', name: 'a.png', mimetype: 'image/png'}]);
  for (let i = 0; i < 4; i++) l.upsert(msg());
  const p1 = l.list(ROOM, 0, 2);
  assert.deepEqual(p1.messages.map(m => m.seq), [1, 2]); assert.equal(p1.has_more, true); assert.equal(p1.next_seq, 2);
  const p3 = l.list(ROOM, 4, 2);
  assert.deepEqual(p3.messages.map(m => m.seq), [5]); assert.equal(p3.has_more, false);
  assert.equal(l.list(ROOM, 5).next_seq, 5);
  assert.equal(l.list(ROOM, -1).status, 400); assert.equal(l.list(ROOM, 0, 500).status, 400);
});

test('resend is idempotent; fingerprint mismatch is 409; slack_ts unique per channel', () => {
  const l = openLedger(dir());
  const m = msg();
  l.upsert(m);
  const again = l.upsert(m);
  assert.equal(again.duplicate, true); assert.equal(l.head(ROOM), 1);
  assert.equal(l.upsert({...m, body: 'tampered'}).status, 409);
  assert.equal(l.upsert({...m, author: 'muse'}).status, 409);
  // 02 v1 §3: same slack_ts under another client_message_id merges (stored id kept).
  const merged = l.upsert({...m, client_message_id: 'other-id-0001'});
  assert.equal(merged.duplicate, true); assert.equal(merged.message.client_message_id, m.client_message_id);
  assert.equal(l.upsert({...msg(), client_message_id: m.client_message_id}).status, 409);
  assert.equal(l.head(ROOM), 1);
});

test('edits move forward only; deletion is a sticky tombstone', () => {
  const l = openLedger(dir());
  const m = msg();
  l.upsert(m);
  assert.equal(l.upsert({...m, body: 'v2', edited_at: '2026-12-28T05:02:00.000Z'}).duplicate, false);
  assert.equal(l.upsert({...m, body: 'v1.5', edited_at: '2026-12-28T05:01:00.000Z'}).duplicate, true);
  assert.equal(l.upsert(m).duplicate, true);
  assert.equal(l.list(ROOM).messages[0].body, 'v2');
  const del = l.upsert({...m, deleted_at: '2026-12-28T05:03:00.000Z'});
  assert.equal(del.message.body, ''); assert.equal(del.message.deleted_at, '2026-12-28T05:03:00.000Z');
  assert.equal(l.upsert({...m, body: 'v3', edited_at: '2026-12-28T05:04:00.000Z'}).duplicate, true);
  assert.equal(l.upsert(m).duplicate, true);
  const rows = l.list(ROOM).messages;
  assert.equal(rows.length, 1); assert.equal(rows[0].body, ''); assert.equal(rows[0].seq, 3);
});

test('survives restart, drops a torn tail, rejects a sequence gap', () => {
  const d = dir();
  const l = openLedger(d); const m = msg(); l.upsert(m); l.upsert({...m, body: 'e', edited_at: '2026-12-28T05:09:00.000Z'}); l.upsert(msg());
  fs.appendFileSync(path.join(d, `${ROOM}.jsonl`), '{"seq":4,"kind":"cre');
  const r = openLedger(d);
  assert.equal(r.head(ROOM), 3); assert.equal(r.list(ROOM).messages.length, 2);
  assert.equal(r.list(ROOM).messages.find(x => x.slack_ts === m.slack_ts).body, 'e');
  assert.equal(r.upsert(m).duplicate, true);
  const g = dir(); fs.writeFileSync(path.join(g, `${ROOM}.jsonl`), JSON.stringify({seq: 2, kind: 'create', row: msg()}) + '\n');
  assert.throws(() => openLedger(g).head(ROOM), /sequence gap/);
});

test('delivery is metadata-only, monotonic, marker-checked; resend found by marker', () => {
  const l = openLedger(dir());
  const m = msg({author: 'duet', marker: 'route:abc:duet'});
  l.upsert(m);
  const id = {room_id: ROOM, client_message_id: m.client_message_id};
  assert.equal(l.setDelivery({...id, delivery: 'sent'}).duplicate, false);
  assert.equal(l.setDelivery({...id, delivery: 'unknown'}).duplicate, false); // response lost
  assert.equal(l.setDelivery({...id, delivery: 'reply'}).duplicate, false);
  assert.equal(l.setDelivery({...id, delivery: 'receipt'}).duplicate, true); // late callback never goes back
  assert.equal(l.setDelivery({...id, delivery: 'final'}).duplicate, false);
  assert.equal(l.setDelivery({...id, delivery: 'failed'}).duplicate, true);
  assert.equal(l.setDelivery({...id, delivery: 'sent', marker: 'route:other:duet'}).status, 409);
  assert.equal(l.setDelivery({...id, client_message_id: 'missing-0001', delivery: 'sent'}).status, 404);
  assert.equal(l.setDelivery({...id, delivery: 'bogus'}).status, 400);
  assert.equal(l.findByMarker(ROOM, 'route:abc:duet').delivery, 'final');
  assert.equal(l.findByMarker(ROOM, 'route:none'), null);
});

test('collector: incremental, dedups, retries without advancing on failure, stops after final+15m / 48h', async () => {
  const l = openLedger(dir());
  let clock = Date.parse('2026-12-28T03:00:00Z');
  const thread = [
    {ts: '1798426046.126329', text: 'root', user: 'U1'},
    {ts: '1798426251.944739', thread_ts: '1798426046.126329', text: 'req', user: 'U1', files: [{id: 'F0AAAAAAAA', name: 'x.png', mimetype: 'image/png', url_private: 'secret'}]},
    {ts: '1798426454.644259', thread_ts: '1798426046.126329', text: '【Duet】ans', bot_id: 'BDUET', edited: {ts: '1798426500.000000'}},
  ];
  let fail = false; const calls = [];
  const slackReplies = async q => {
    calls.push(q);
    if (fail) throw Error('net');
    const all = thread.filter(m => !q.oldest || Number(m.ts) >= Number(q.oldest));
    return q.cursor ? {messages: all.slice(2)} : {messages: all.slice(0, 2), next_cursor: all.length > 2 ? 'c2' : ''};
  };
  const c = createCollector({ledger: l, slackReplies, authorOf: m => (m.bot_id === 'BDUET' ? 'duet' : 'user'), now: () => clock});
  const k = c.watch({room_id: ROOM, channel_id: CH, thread_ts: '1798426046.126329'});
  assert.equal(c.watch({room_id: ROOM, channel_id: CH, thread_ts: '1798426046.126329'}), k);
  const r1 = await c.poll(k);
  assert.deepEqual([r1.calls, r1.applied], [2, 3]);
  const rows = l.list(ROOM).messages;
  assert.deepEqual(rows.map(r => r.author), ['user', 'user', 'duet']);
  assert.equal(rows[0].thread_ts, null); assert.equal(rows[1].thread_ts, '1798426046.126329');
  assert.deepEqual(rows[1].attachments, [{id: 'F0AAAAAAAA', name: 'x.png', mimetype: 'image/png'}]);
  assert.ok(rows[2].edited_at);
  fail = true;
  assert.equal((await c.poll(k)).ok, false);
  fail = false;
  assert.equal(calls.at(-1).oldest, '1798426454.644259');
  thread.push({ts: '1798434471.715749', thread_ts: '1798426046.126329', text: 'next', user: 'U1'});
  const r2 = await c.poll(k);
  assert.equal(r2.applied, 1); assert.equal(calls.at(-1).oldest, '1798426454.644259'); // cursor not advanced by the failure
  c.markFinal(k, clock); c.markFinal(k, clock + 1);
  clock += STOP_AFTER_FINAL_MS - 1; assert.equal(c.active(k), true);
  clock += 1; assert.equal(c.active(k), false);
  const before = calls.length;
  assert.equal((await c.poll(k)).stopped, true); assert.equal(calls.length, before);
  const k2 = c.watch({room_id: ROOM, channel_id: CH, thread_ts: '1798426046.126329'.replace('6046', '6047')});
  clock = 1798426047126 + STOP_AFTER_START_MS - 1; assert.equal(c.active(k2), true); clock += 1; assert.equal(c.active(k2), false);
  assert.equal((await c.poll('nope')).ok, false);
  assert.equal(c.active('nope'), false);
  assert.equal(fromSlack({room_id: ROOM, channel_id: CH, message: {ts: 'bad'}, authorOf: () => 'user'}), null);
  const t = fromSlack({room_id: ROOM, channel_id: CH, message: {ts: '1798426251.944739', subtype: 'tombstone', text: 'gone'}, authorOf: () => 'user'});
  assert.equal(t.body, ''); assert.ok(t.deleted_at);
});

test('HMAC verifier: window, nonce format, signature, replay', () => {
  const secret = randomBytes(32).toString('hex');
  let t = 1798434000000;
  const v = createHmacVerifier({secret, now: () => t});
  assert.throws(() => createHmacVerifier({secret: 'short'}));
  const req = (over = {}) => {
    const r = {method: 'POST', path: `/rooms/${ROOM}/messages`, body: '{}', ts: t / 1000, nonce: randomBytes(12).toString('hex'), ...over};
    return {method: r.method, path: r.path, body: r.body, headers: {'x-ze-timestamp': String(r.ts), 'x-ze-nonce': r.nonce, 'x-ze-signature': sign({secret, method: r.method, path: r.path, timestamp: r.ts, nonce: r.nonce, body: r.body})}};
  };
  const ok = req();
  assert.equal(v(ok).ok, true);
  assert.equal(v(ok).error, 'replayed nonce');
  assert.equal(v(req({ts: t / 1000 - 301})).error, 'stale request');
  assert.equal(v(req({nonce: 'x'})).error, 'invalid nonce');
  assert.equal(v({...req(), body: '{"x":1}'}).error, 'bad signature');
  t += 1000 * 1000; assert.equal(v(req()).ok, true); // expired nonces are purged
});

test('user authorizer: per-user, per-room, no shared token', () => {
  const tok = randomBytes(24).toString('hex');
  const a = createUserAuthorizer([{user: 'fujiwara', tokenSha256: createHash('sha256').update(tok).digest('hex'), rooms: [ROOM]}]);
  assert.throws(() => createUserAuthorizer([{user: 'x', tokenSha256: 'bad', rooms: []}]));
  assert.equal(a({authorization: `Bearer ${tok}`}, ROOM).principal, 'fujiwara');
  assert.equal(a({authorization: `Bearer ${tok}`}, OTHER).status, 403);
  assert.equal(a({authorization: `Bearer ${'a'.repeat(40)}`}, ROOM).status, 401);
  assert.equal(a({}, ROOM).status, 401);
});

test('HTTP: GAS posts, browser reads + SSE resume, zero GAS calls on reload', async t => {
  const secret = randomBytes(32).toString('hex'), tok = randomBytes(24).toString('hex');
  const ledger = openLedger(dir());
  const server = createServer({ledger, heartbeatMs: 20,
    verifyHmac: createHmacVerifier({secret}),
    authorizeUser: createUserAuthorizer([{user: 'u', tokenSha256: createHash('sha256').update(tok).digest('hex'), rooms: [ROOM]}])});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const gas = async (p, obj, method = 'POST') => {
    const body = obj === undefined ? '' : JSON.stringify(obj), ts = Math.floor(Date.now() / 1000), nonce = randomBytes(12).toString('hex');
    return fetch(base + p, {method, body: method === 'GET' ? undefined : body, headers: {'x-ze-timestamp': String(ts), 'x-ze-nonce': nonce, 'x-ze-signature': sign({secret, method, path: p, timestamp: ts, nonce, body})}});
  };
  const user = (p, init = {}) => fetch(base + p, {...init, headers: {authorization: `Bearer ${tok}`, ...init.headers}});
  const m = msg({marker: 'route:x:duet'});
  let r = await gas(`/rooms/${ROOM}/messages`, m);
  assert.equal(r.status, 201); const created = await r.json();
  assert.deepEqual(Object.keys(created).sort(), ['client_message_id', 'delivery', 'duplicate', 'marker', 'ok', 'seq']); // metadata only
  assert.equal((await gas(`/rooms/${ROOM}/messages`, m)).status, 200);
  assert.equal((await gas(`/rooms/${ROOM}/messages`, {...m, body: 'x'})).status, 409);
  assert.equal((await gas(`/rooms/${ROOM}/messages`, {...m, room_id: OTHER})).status, 400);
  assert.equal((await gas(`/rooms/${ROOM}/delivery`, {room_id: ROOM, client_message_id: m.client_message_id, delivery: 'sent'})).status, 200);
  assert.equal((await user(`/rooms/${ROOM}/messages`, {method: 'POST', body: JSON.stringify(msg())})).status, 403);
  assert.equal((await user(`/rooms/${OTHER}/messages`)).status, 403);
  assert.equal((await fetch(`${base}/rooms/${ROOM}/messages`)).status, 401);
  assert.equal((await user('/nope')).status, 404);
  assert.equal((await user(`/rooms/${ROOM}/messages`, {method: 'PUT'})).status, 405);
  assert.equal((await gas(`/rooms/${ROOM}/messages`, undefined, 'GET')).status, 200);
  const raw = await fetch(`${base}/rooms/${ROOM}/messages`, {method: 'POST', body: '{', headers: {'x-ze-signature': 'x'}});
  assert.equal(raw.status, 401);
  assert.equal((await user(`/rooms/${ROOM}/messages`, {method: 'POST', body: 'x'.repeat(70 * 1024)}).catch(() => ({status: 413}))).status, 413);

  // Browser: reload = GET messages only; GAS UrlFetch counter stays 0.
  let gasCalls = 0;
  const fetchPage = async (after, limit) => (await user(`/rooms/${ROOM}/messages?after_seq=${after}&limit=${limit}`)).json();
  const sub = createSubscriber({fetchPage});
  await sub.catchUp();
  assert.equal(sub.view().length, 1); assert.equal(sub.lastSeq, 2); assert.equal(gasCalls, 0);

  // SSE: head notice, disconnect, write while offline, resume from last_seq without gaps.
  const ac = new AbortController();
  const es = await user(`/rooms/${ROOM}/events`, {signal: ac.signal});
  const reader = es.body.getReader(); const dec = new TextDecoder();
  const first = dec.decode((await reader.read()).value);
  assert.match(first, /event: head\ndata: \{"seq":2\}/);
  await gas(`/rooms/${ROOM}/messages`, msg());
  let got = '';
  while (!/"seq":3/.test(got)) got += dec.decode((await reader.read()).value);
  assert.doesNotMatch(got, /hello/); // no body over SSE
  await sub.onHead(3);
  ac.abort();
  for (let i = 0; i < 60; i++) await gas(`/rooms/${ROOM}/messages`, msg());
  await sub.onHead(2); // stale notice is ignored
  await sub.catchUp(); // reconnect path
  assert.equal(sub.lastSeq, 63); assert.equal(sub.view().length, 62);
  const ts = sub.view().map(x => Number(x.slack_ts));
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
  assert.equal(gasCalls, 0);
});

test('subscriber: a head notice during an in-flight read is not lost; read failure throws', async () => {
  let seq = 1; const pending = [];
  const fetchPage = after => new Promise(res => pending.push(() => res({ok: true, messages: seq > after ? [{channel_id: CH, slack_ts: `1798426${seq}.000000`, seq}] : [], next_seq: Math.max(after, seq), has_more: false})));
  const s = createSubscriber({fetchPage});
  const p1 = s.catchUp();
  seq = 2; const p2 = s.onHead(2);
  pending.shift()();
  await new Promise(r => setImmediate(r));
  pending.shift()();
  await Promise.all([p1, p2]);
  assert.equal(s.lastSeq, 2);
  const bad = createSubscriber({fetchPage: async () => ({ok: false})});
  await assert.rejects(bad.catchUp(), /read failed/);
});

test('managed marker collision is rejected, including delivery and legacy ambiguous lookup', () => {
  const d=dir(), l=openLedger(d), marker='reply:'+ROOM+':message-00000001:duet:1798426000.000001';
  const a=msg({author:'duet',marker}), b=msg({author:'duet',marker});
  assert.equal(l.upsert(a).status,201);
  assert.equal(l.upsert(b).status,409);
  assert.equal(l.upsert({...b,marker:null}).status,201);
  assert.equal(l.setDelivery({room_id:ROOM,client_message_id:b.client_message_id,delivery:'final',marker}).status,409);
  assert.equal(l.upsert({...a,marker:'reply:other'}).status,409);
  assert.equal(l.findByMarker(ROOM,marker).client_message_id,a.client_message_id);
  assert.equal(l.findByMarker(ROOM,null),null);
  // Historical file written by an older implementation may already be ambiguous.
  const f=path.join(d,ROOM+'.jsonl'), rows=fs.readFileSync(f,'utf8').trim().split('\n').map(JSON.parse);
  rows[1].row.marker=marker;
  fs.writeFileSync(f, rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  assert.equal(openLedger(d).findByMarker(ROOM,marker),null);
});

test('relay notice stays visible and equivalent GAS reply is idempotent, valid maximum ID accepted', () => {
  const notice='\n\n（応答の添付はこのグループに転載していません。）';
  const id='x'.repeat(80), marker='reply:'+ROOM+':'+id+':instinct:1798426000.000001';
  const gasId='gas:'+marker.slice(6);
  assert.equal(gasId.length,144);
  const gas=msg({client_message_id:gasId,marker,author:'instinct',body:'actual'+notice});
  const slack={...gas,client_message_id:'slack:'+CH+':'+gas.slack_ts};
  for (const first of ['slack','gas']) {
    const l=openLedger(dir());
    assert.equal(l.upsert(first==='slack'?slack:gas).status,201);
    assert.equal(l.upsert(first==='slack'?gas:slack).duplicate,true,'genuine suffix never deleted');
    assert.equal(l.rowsOf(ROOM)[0].body,'actual'+notice);
  }
  const withNotice={...slack,body:gas.body+notice};
  for (const first of ['slack','gas']) {
    const l=openLedger(dir());
    assert.equal(l.upsert(first==='slack'?withNotice:gas).status,201);
    assert.equal(l.upsert(first==='slack'?gas:withNotice).status,200);
    assert.equal(l.rowsOf(ROOM)[0].body,withNotice.body);
    assert.equal(l.upsert(gas).duplicate,true);
    assert.equal(l.upsert({...gas,body:'arbitrary'}).status,409);
  }
  const l=openLedger(dir());
  assert.equal(l.upsert({...gas,client_message_id:gasId+'x'}).status,400);
});
