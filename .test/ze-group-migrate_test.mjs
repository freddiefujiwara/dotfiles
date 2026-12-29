// Task 06 (history migration / reconciliation) against 02 v1 (Muse 2026-12-28 15:32 JST).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {openLedger} from '../prototype/ze-group/ledger.mjs';
import {fromSlack, managedSlackMessage, directOwnerSlackMessage, createCollector} from '../prototype/ze-group/slack-collect.mjs';
import {migrate, rollback, snapshot, readWholeThread, reconcile, main, authorResolver, slackWebReplies} from '../prototype/ze-group/migrate.mjs';

const ROOM = 'f4866e1072011faacfadb7f17061e768';
const CH = 'C0CTZTZ7421';
const THREAD = '1798426046.126329';
const dir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-mig-')); fs.chmodSync(d, 0o700); return d; };
const file = d => path.join(d, `${ROOM}.jsonl`);
const sha = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
let clock = Date.parse('2026-12-28T07:00:00.000Z');
const now = () => new Date(clock += 1000).toISOString();

const root = {ts: THREAD, text: 'root', user: 'U1'};
const reply = (i, over = {}) => ({ts: `17984262${String(i).padStart(2, '0')}.000100`, thread_ts: THREAD, text: `reply ${i}`, user: 'U1', ...over});
// Fake Slack: pages of `size`; mutate `state.messages` between runs.
const fakeSlack = (state, size = 2) => {
  const calls = [];
  const fn = async ({channel, ts, cursor}) => {
    calls.push({channel, ts, cursor});
    if (state.fail) throw state.fail;
    const start = cursor ? Number(cursor) : 0;
    const page = state.messages.slice(start, start + size);
    const more = start + size < state.messages.length;
    if (state.partial && start > 0) return {ok: true, messages: page, has_more: true};
    return {ok: true, messages: page, has_more: more, next_cursor: more ? String(start + size) : ''};
  };
  fn.calls = calls;
  return fn;
};
const run = (d, state, over = {}) => migrate({dir: d, room_id: ROOM, channel_id: CH, thread_ts: THREAD, slackReplies: fakeSlack(state), now, ...over});

test('dry-run is the default: counts and head_seq only, nothing written', async () => {
  const d = dir();
  const state = {messages: [root, reply(1), reply(2, {files: [{id: 'F0123456789', name: 'a.png', mimetype: 'image/png', url_private: 'https://x/secret'}]})]};
  const r = await run(d, state);
  assert.equal(r.mode, 'dry-run'); assert.equal(r.ok, true);
  assert.equal(r.create, 3); assert.equal(r.applied, 3); assert.equal(r.head_seq, 3); assert.equal(r.head_seq_before, 0);
  assert.equal(fs.existsSync(file(d)), false, 'dry-run must not touch the ledger dir');
  const text = JSON.stringify(r);
  assert.ok(!text.includes('reply') && !text.includes('root') && !text.includes('secret'), 'report carries no bodies or URLs');
  assert.deepEqual(Object.keys(r).sort(), ['applied', 'conflict', 'create', 'delete', 'duplicate', 'edit', 'forced_edit', 'head_seq', 'head_seq_before', 'invalid', 'kept_gas', 'mode', 'ok', 'slack_messages'].sort());
});

test('apply then re-run: applied=0 and seq unchanged (dry-run and apply)', async () => {
  const d = dir(), snaps = dir();
  const state = {messages: [reply(2), root, reply(1)]}; // arrival order shuffled
  const a = await run(d, state, {apply: true, snapshotDir: snaps});
  assert.equal(a.applied, 3); assert.equal(a.head_seq, 3);
  const rows = openLedger(d).rowsOf(ROOM);
  assert.deepEqual(rows.map(x => x.slack_ts), [THREAD, reply(1).ts, reply(2).ts], 'inserted in slack_ts order');
  assert.ok(rows.every(x => x.client_message_id === `slack:${CH}:${x.slack_ts}`));
  const before = sha(file(d));
  const again = await run(d, state, {apply: true, snapshotDir: snaps});
  assert.equal(again.applied, 0); assert.equal(again.head_seq, 3); assert.equal(again.duplicate, 3);
  assert.equal(sha(file(d)), before);
  const dry = await run(d, state);
  assert.equal(dry.applied, 0); assert.equal(dry.head_seq, 3);
});

test('edits: edited.ts newer => edit; body differs without edited.ts => forced edit; both idempotent', async () => {
  const d = dir(), s = dir();
  const state = {messages: [root, reply(1), reply(2)]};
  await run(d, state, {apply: true, snapshotDir: s});
  state.messages = [root, reply(1, {text: 'edited', edited: {ts: '1798440000.000000'}}), reply(2, {text: 'silently changed'})];
  const r = await run(d, state, {apply: true, snapshotDir: s});
  assert.equal(r.edit, 2); assert.equal(r.forced_edit, 1); assert.equal(r.applied, 2); assert.equal(r.head_seq, 5);
  const rows = new Map(openLedger(d).rowsOf(ROOM).map(x => [x.slack_ts, x]));
  assert.equal(rows.get(reply(1).ts).body, 'edited');
  assert.equal(rows.get(reply(2).ts).body, 'silently changed'); assert.ok(rows.get(reply(2).ts).edited_at);
  const again = await run(d, state, {apply: true, snapshotDir: s});
  assert.equal(again.applied, 0); assert.equal(again.head_seq, 5);
});

test('absence in a complete read => sticky tombstone; reappearance never resurrects', async () => {
  const d = dir(), s = dir();
  const state = {messages: [root, reply(1), reply(2), reply(3)]};
  await run(d, state, {apply: true, snapshotDir: s});
  state.messages = [root, reply(1), reply(3, {subtype: 'tombstone', text: 'This message was deleted.'})];
  const r = await run(d, state, {apply: true, snapshotDir: s});
  assert.equal(r.delete, 2); assert.equal(r.applied, 2);
  const rows = new Map(openLedger(d).rowsOf(ROOM).map(x => [x.slack_ts, x]));
  for (const ts of [reply(2).ts, reply(3).ts]) {
    assert.equal(rows.get(ts).body, ''); assert.deepEqual(rows.get(ts).attachments, []); assert.ok(rows.get(ts).deleted_at);
  }
  state.messages = [root, reply(1), reply(2), reply(3)]; // late / stale read brings them back
  const again = await run(d, state, {apply: true, snapshotDir: s});
  assert.equal(again.applied, 0); assert.equal(again.duplicate, 4);
  assert.equal(openLedger(d).rowsOf(ROOM).find(x => x.slack_ts === reply(2).ts).body, '');
});

test('failure, 429 and partial reads: no write, no delete, retry-after surfaced', async () => {
  const d = dir(), s = dir();
  const state = {messages: [root, reply(1), reply(2), reply(3)]};
  await run(d, state, {apply: true, snapshotDir: s});
  const before = sha(file(d));
  state.messages = [root]; // would delete 3 if judged
  for (const [over, err] of [[{fail: Object.assign(Error('x'), {status: 429, retryAfter: 30})}, 'rate limited'],
    [{fail: Error('ECONNRESET')}, 'slack unavailable']]) {
    const r = await run(d, {...state, ...over}, {apply: true, snapshotDir: s});
    assert.equal(r.ok, false); assert.equal(r.error, err); assert.equal(r.applied, 0);
    if (err === 'rate limited') assert.equal(r.retry_after, 30);
  }
  const partial = await run(d, {messages: [root, reply(1), reply(2)], partial: true}, {apply: true, snapshotDir: s});
  assert.deepEqual([partial.ok, partial.error], [false, 'partial response']);
  for (const bad of [async () => ({ok: false, error: 'ratelimited'}), async () => ({messages: 'x'})]) {
    await assert.rejects(readWholeThread({slackReplies: bad, channel: CH, ts: THREAD}), /partial response/);
  }
  await assert.rejects(readWholeThread({slackReplies: async () => ({ok: true, messages: [], next_cursor: 'again'}), channel: CH, ts: THREAD, maxPages: 3}), /too many pages/);
  assert.equal(sha(file(d)), before, 'ledger untouched');
  assert.equal(fs.readdirSync(s).length, 1, 'only the first apply snapshot; none for failed reads');
});

test('GAS-posted row with another client_message_id merges with the Slack copy', async () => {
  const d = dir(), s = dir();
  const l = openLedger(d);
  const r1 = reply(1);
  l.upsert({room_id: ROOM, channel_id: CH, slack_ts: r1.ts, thread_ts: THREAD, client_message_id: 'gas-0000001', author: 'user', body: r1.text, attachments: [], created_at: new Date(Number(r1.ts) * 1000).toISOString(), marker: 'm:1', delivery: 'sent'});
  const r = await run(d, {messages: [root, r1]}, {apply: true, snapshotDir: s});
  assert.deepEqual([r.create, r.duplicate, r.conflict, r.head_seq], [1, 1, 0, 2]);
  const row = openLedger(d).rowsOf(ROOM).find(x => x.slack_ts === r1.ts);
  assert.equal(row.client_message_id, 'gas-0000001'); assert.equal(row.marker, 'm:1'); assert.equal(row.delivery, 'sent');
});

test('author / thread mismatches are conflicts, counted and never overwritten', async () => {
  const d = dir(), s = dir();
  await run(d, {messages: [root, reply(1)]}, {apply: true, snapshotDir: s, authorOf: () => 'muse'});
  const r = await run(d, {messages: [root, reply(1, {text: 'changed'})]}, {apply: true, snapshotDir: s, authorOf: () => 'user'});
  assert.equal(r.conflict, 2); assert.equal(r.applied, 0);
  assert.equal(openLedger(d).rowsOf(ROOM)[1].body, 'reply 1');
  // A brand-new row whose client id is taken elsewhere surfaces as a 409 conflict too.
  const l = openLedger(d);
  const c = reconcile({ledger: {rowsOf: () => [], upsert: () => ({ok: false, status: 409}), tombstone: () => ({})}, room_id: ROOM, channel_id: CH, thread_ts: THREAD, messages: [reply(9), {ts: 'bad'}, reply(9)], authorOf: () => 'user', observedAt: now});
  assert.deepEqual([c.conflict, c.invalid, c.duplicate], [0, 1, 0]); // malformed ts aborts before any writes
  const duplicate = reconcile({ledger: {rowsOf: () => [], upsert: () => ({ok:false,status:409}), tombstone:()=>({})},room_id:ROOM,channel_id:CH,thread_ts:THREAD,messages:[reply(9),reply(9)],authorOf:()=> 'user',observedAt:now});
  assert.deepEqual([duplicate.conflict,duplicate.invalid,duplicate.duplicate],[1,0,1]);
  assert.equal(l.head(ROOM), 2);
  const inv = reconcile({ledger: openLedger(dir()), room_id: ROOM, channel_id: CH, thread_ts: THREAD, messages: [reply(4, {files: [{id: 'bad'}]})], authorOf: () => 'user', observedAt: now});
  assert.equal(inv.invalid, 1);
});

test('snapshot + sha256 and rollback restore exactly; absent snapshot removes; tamper rejected', async () => {
  const d = dir(), s = dir();
  const first = await run(d, {messages: [root, reply(1)]}, {apply: true, snapshotDir: s});
  const m0 = path.join(s, first.snapshot);
  assert.equal(JSON.parse(fs.readFileSync(m0)).absent, true);
  const sum1 = sha(file(d));
  const second = await run(d, {messages: [root, reply(2)]}, {apply: true, snapshotDir: s});
  assert.equal(second.snapshot_sha256, sum1); assert.notEqual(sha(file(d)), sum1);
  const m1 = path.join(s, second.snapshot);
  assert.equal((fs.statSync(m1).mode & 0o777), 0o600);
  assert.deepEqual(rollback({dir: d, manifest: m1}), {ok: true, room_id: ROOM, restored: 'file', sha256: sum1});
  assert.equal(sha(file(d)), sum1); assert.equal(openLedger(d).head(ROOM), 2);
  assert.equal(rollback({dir: d, manifest: m0}).restored, 'absent'); assert.equal(fs.existsSync(file(d)), false);
  const snapFile = path.join(s, JSON.parse(fs.readFileSync(m1)).snapshot);
  fs.appendFileSync(snapFile, 'x');
  assert.throws(() => rollback({dir: d, manifest: m1}), /checksum mismatch/);
  const badManifest = path.join(s, 'bad.json'); fs.writeFileSync(badManifest, JSON.stringify({room_id: 'nope'}));
  assert.throws(() => rollback({dir: d, manifest: badManifest}), /invalid manifest/);
  assert.throws(() => snapshot({dir: d, room_id: ROOM, snapshotDir: s, stamp: second.snapshot.split('.')[1]}), /snapshot exists/);
  const open = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-mig-')); fs.chmodSync(open, 0o755);
  assert.throws(() => snapshot({dir: d, room_id: ROOM, snapshotDir: open, stamp: '1'}), /private snapshot/);
});

test('input validation and private directories', async () => {
  const d = dir();
  for (const [over, re] of [[{room_id: 'x'}, /room_id/], [{channel_id: 'general'}, /channel_id/], [{thread_ts: '1'}, /thread_ts/], [{apply: true}, /snapshot directory/]]) {
    await assert.rejects(run(d, {messages: []}, over), re);
  }
  const open = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-mig-')); fs.chmodSync(open, 0o755);
  await assert.rejects(run(open, {messages: []}), /private ledger directory/);
  assert.equal((await run(d, {messages: []}, {slackReplies: () => { throw TypeError('bug'); }})).error, 'slack unavailable');
});

test('ledger envelope v:1 is written; missing v reads as v1; v>1, unknown kind, seq gap fail closed', () => {
  const d = dir();
  const l = openLedger(d);
  l.upsert({room_id: ROOM, channel_id: CH, slack_ts: THREAD, thread_ts: null, client_message_id: `slack:${CH}:${THREAD}`, author: 'user', body: 'x', created_at: '2026-12-28T02:47:26.000Z'});
  const line = JSON.parse(fs.readFileSync(file(d), 'utf8'));
  assert.equal(line.v, 1); assert.equal(line.kind, 'create');
  const legacy = dir(); const {v: _v, ...noV} = line;
  fs.writeFileSync(file(legacy), JSON.stringify(noV) + '\n');
  assert.equal(openLedger(legacy).head(ROOM), 1);
  for (const [mutate, re] of [[e => ({...e, v: 2}), /unsupported ledger version/], [e => ({...e, kind: 'purge'}), /unknown ledger kind/], [e => ({...e, seq: 2}), /sequence gap/]]) {
    const bad = dir(); fs.writeFileSync(file(bad), JSON.stringify(mutate(line)) + '\n');
    assert.throws(() => openLedger(bad).head(ROOM), re);
  }
  // tombstone API: 400 / 404 / no-op on re-delete
  assert.equal(l.tombstone({room_id: ROOM, channel_id: CH, slack_ts: THREAD, deleted_at: 'x'}).status, 400);
  assert.equal(l.tombstone({room_id: ROOM, channel_id: CH, slack_ts: '1798426000.000000', deleted_at: '2026-12-28T07:00:00.000Z'}).status, 404);
  assert.equal(l.tombstone({room_id: ROOM, channel_id: CH, slack_ts: THREAD, deleted_at: '2026-12-28T07:00:00.000Z'}).duplicate, false);
  assert.equal(l.tombstone({room_id: ROOM, channel_id: CH, slack_ts: THREAD, deleted_at: '2026-12-28T07:01:00.000Z'}).duplicate, true);
  assert.equal(l.head(ROOM), 2);
});

test('CLI: dry-run via Slack Web API (paged), 429, rollback, missing token; token never printed', async () => {
  const d = dir(), s = dir(), out = [];
  const pages = [{ok: true, messages: [root, reply(1)], has_more: true, response_metadata: {next_cursor: 'c2'}}, {ok: true, messages: [reply(2)], has_more: false}];
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({url: String(url), auth: init.headers.authorization});
    const p = new URL(url).searchParams.get('cursor') === 'c2' ? pages[1] : pages[0];
    return {status: 200, ok: true, json: async () => p, headers: new Headers()};
  };
  const env = {SLACK_BOT_TOKEN: 'xoxb-test-secret'};
  const authors = path.join(s, 'authors.json'); fs.writeFileSync(authors, JSON.stringify({U1: 'user'}));
  const code = await main(['--dir', d, '--room', ROOM, '--channel', CH, '--thread', THREAD, '--authors', authors], {env, out: x => out.push(x), fetchImpl});
  assert.equal(code, 0);
  const rep = JSON.parse(out[0]);
  assert.deepEqual([rep.mode, rep.create, rep.head_seq], ['dry-run', 3, 3]);
  assert.equal(seen.length, 2); assert.ok(!seen[0].url.includes('oldest'), 'full read, no oldest');
  assert.equal(seen[0].auth, 'Bearer xoxb-test-secret'); assert.ok(!out.join('').includes('xoxb'));
  const r429 = async () => ({status: 429, ok: false, headers: new Headers({'retry-after': '12'})});
  assert.equal(await main(['--dir', d, '--room', ROOM, '--channel', CH, '--thread', THREAD], {env, out: x => out.push(x), fetchImpl: r429}), 2);
  assert.deepEqual([JSON.parse(out[1]).error, JSON.parse(out[1]).retry_after], ['rate limited', 12]);
  const r500 = async () => ({status: 500, ok: false, headers: new Headers()});
  assert.equal(await main(['--dir', d, '--room', ROOM, '--channel', CH, '--thread', THREAD], {env, out: x => out.push(x), fetchImpl: r500}), 2);
  assert.equal(await main(['--apply', '--dir', d, '--room', ROOM, '--channel', CH, '--thread', THREAD, '--snapshot-dir', s], {env, out: x => out.push(x), fetchImpl}), 0);
  const applied = JSON.parse(out[3]);
  assert.equal(applied.mode, 'apply'); assert.equal(applied.applied, 3);
  assert.equal(await main(['--dir', d, '--rollback', path.join(s, applied.snapshot)], {env, out: x => out.push(x)}), 0);
  assert.equal(JSON.parse(out[4]).restored, 'absent');
  await assert.rejects(main(['--dir', d, '--room', ROOM], {env: {}, out: () => {}}), /SLACK_BOT_TOKEN/);
  await assert.rejects(main(['stray'], {env, out: () => {}}), /unknown argument/);
  assert.equal(authorResolver({B1: 'muse'})({bot_id: 'B1', user: 'U9'}), 'muse');
  assert.equal(authorResolver()({user: 'U9'}), 'user');
  assert.equal(typeof slackWebReplies('t'), 'function');
});

test('shared GAS sender: 83 Slack records -> 82 visible rows, exact body/author/marker and idempotent apply', async () => {
  const d = dir(), snaps = dir();
  const owner = {bot_id: 'BOWNER', user: 'UOWNER'};
  const authorOf = authorResolver({BOWNER: 'user'});
  const marker = (kind, ...parts) => '\n\n[/ai-group:' + [kind, ROOM, ...parts].join(':') + ']';
  const id = 'message-00000001';
  const managedRoot = {...root, ...owner, text: '/ai グループ: synthetic' + marker('root')};
  const users = Array.from({length: 20}, (_, i) => reply(i + 1, {...owner, text: '【Instinct】literal &amp; &lt;x&gt; &amp;lt;' + marker('msg', id + i)}));
  const labels = ['Muse', 'Instinct', 'Duet'];
  const agents = Array.from({length: 62}, (_, i) => {
    const label = labels[i % labels.length], ts = '1798426000.' + String(i).padStart(6, '0');
    return reply(i + 21, {...owner, text: '【' + label + '】response &amp; &lt;x&gt;' + (i === 0 ? '\n\n（応答の添付はこのグループに転載していません。）' : '') + marker('reply', id, label.toLowerCase(), ts)});
  });
  const state = {messages: [managedRoot, ...users, ...agents]};
  const first = await run(d, state, {authorOf, apply: true, snapshotDir: snaps});
  assert.deepEqual([first.slack_messages, first.create, first.conflict, first.invalid], [83, 82, 0, 0]);
  const ledger = openLedger(d), rows = ledger.rowsOf(ROOM);
  assert.equal(rows.filter(r => r.author === 'user').length, 20);
  assert.equal(rows[0].body, '【Instinct】literal & <x> &lt;');
  assert.equal(rows[20].body, 'response & <x>\n\n（応答の添付はこのグループに転載していません。）');
  assert.deepEqual(rows.slice(20).map(r => r.author), agents.map((_, i) => labels[i % 3].toLowerCase()));
  // Actual signed GAS POST shape must deduplicate the Slack-first row, including decimal timestamp in marker.
  for (const r of rows) {
    const result = ledger.upsert({...r, ...(r === rows[20] ? {body:'response & <x>'} : {}), client_message_id: 'gas:' + r.marker.slice(r.marker.indexOf(':') + 1)});
    assert.equal(result.status, 200);
    assert.equal(result.duplicate, true);
    assert.equal(result.message.client_message_id, r.client_message_id);
    assert.equal(ledger.setDelivery({room_id: ROOM, client_message_id: result.message.client_message_id, delivery: 'final', marker: r.marker}).ok, true);
  }
  const again = await run(d, state, {authorOf});
  assert.deepEqual([again.applied, again.conflict, again.invalid, again.duplicate], [0, 0, 0, 82]);
});

test('managed marker boundaries: no prefix spoofing, mismatch, foreign room or unknown sender', async () => {
  const d = dir(), authorOf = authorResolver({BOWNER: 'user', BOTHER: 'muse'});
  const valid = '[/ai-group:reply:' + ROOM + ':message-00000001:duet:1798426000.000001]';
  const managed = (i, text, over = {}) => reply(i, {bot_id: 'BOWNER', text, ...over});
  const messages = [
    managed(1, '【Duet】prefix only'),
    managed(2, '【Muse】mismatch\n\n' + valid),
    managed(3, '【Duet】foreign\n\n' + valid.replace(ROOM, 'a'.repeat(32))),
    managed(4, '【Duet】untrusted\n\n' + valid, {bot_id: 'BUNKNOWN'}),
    managed(5, '【Duet】nested\n\n' + valid + '\n\n[/ai-group:msg:' + ROOM + ':message-00000001]'),
    managed(6, '【dUeT】valid\n\n' + valid),
    managed(7, 'bot\n\n' + valid, {bot_id: 'BOTHER'}),
    managed(8, 'invalid\n\n[/ai-group:root:' + ROOM + ':message-00000001]'),
    managed(9, 'invalid\n\n[/ai-group:msg:' + ROOM + ':message-00000001:duet:1798426000.000001]'),
    managed(10, 'invalid\n\n[/ai-group:reply:' + ROOM + ':message-00000001]'),
    managed(11, 'invalid\n\n[/ai-group:msg:' + ROOM + ']'),
    managed(12, 'invalid wrapper\n\n' + valid),
  ];
  const report = await run(d, {messages}, {authorOf, apply: true, snapshotDir: dir()});
  assert.equal(report.create, 12);
  const rows = openLedger(d).rowsOf(ROOM);
  assert.deepEqual(rows.map(r => r.author), ['user','user','user','user','user','duet','muse','user','user','user','user','user']);
  assert.ok(rows.slice(0,4).every((r,i) => r.body === messages[i].text && r.marker === null));
  assert.ok(rows[4].body.endsWith(valid), 'inner user-supplied marker stays visible');
  assert.equal(rows[5].body, 'valid');
});

test('managed GAS-first row reconciles without edit and explicit agent deletion without sender stays sticky', () => {
  const d = dir(), ledger = openLedger(d), authorOf = authorResolver({BOWNER: 'user'});
  const marker = 'reply:' + ROOM + ':message-00000001:duet:1798426000.000001';
  const agent = reply(1, {bot_id:'BOWNER', text: '【Duet】&lt;x&gt;\n\n[/ai-group:' + marker + ']'});
  const row = {room_id: ROOM, channel_id: CH, slack_ts: agent.ts, thread_ts: THREAD, client_message_id: 'gas:original', author: 'duet', body: '<x>', attachments: [], created_at: new Date(Number(agent.ts)*1000).toISOString(), marker, delivery: 'final'};
  assert.equal(ledger.upsert(row).status, 201);
  const args = {ledger, room_id: ROOM, channel_id: CH, thread_ts: THREAD, authorOf, observedAt: now};
  const report = reconcile({...args, messages:[agent]});
  assert.deepEqual([report.duplicate, report.edit, report.conflict], [1,0,0]);
  const deleted = reconcile({...args, messages:[reply(1, {user:undefined, text:undefined, subtype:'tombstone'})]});
  assert.equal(deleted.delete, 1);
  assert.equal(ledger.rowsOf(ROOM)[0].author, 'duet');
  assert.ok(ledger.rowsOf(ROOM)[0].deleted_at);
  assert.equal(reconcile({...args, messages:[agent]}).duplicate, 1);
});

test('new parser branches: empty text, exact root and exact trailing marker', () => {
  const rootMarker = '\n\n[/ai-group:root:' + ROOM + ']';
  const text = '/ai グループ: title' + rootMarker;
  assert.equal(managedSlackMessage({}, ROOM), null);
  assert.equal(directOwnerSlackMessage({thread_ts:THREAD},ROOM),null);
  assert.equal(directOwnerSlackMessage({ts:THREAD,thread_ts:THREAD},ROOM),null);
  assert.equal(directOwnerSlackMessage({ts:THREAD},ROOM),null);
  assert.deepEqual(managedSlackMessage({text, ts:THREAD, thread_ts:THREAD}, ROOM), {skip:true});
  assert.equal(managedSlackMessage({text, ts:reply(1).ts, thread_ts:THREAD}, ROOM), null);
  assert.equal(managedSlackMessage({text:'other'+rootMarker, ts:THREAD}, ROOM), null);
  assert.equal(managedSlackMessage({text:text+'\n', ts:THREAD}, ROOM), null);
  assert.equal(managedSlackMessage({text:text+' extra', ts:THREAD}, ROOM), null);
  const authorOf = authorResolver({U1:'user'});
  assert.equal(fromSlack({room_id:ROOM,channel_id:CH,message:root,authorOf}).body,'root');
  assert.equal(fromSlack({room_id:ROOM,channel_id:CH,message:{...root,text:undefined},authorOf}).body,'');
  assert.equal(fromSlack({room_id:ROOM,channel_id:CH,message:{...root,ts:undefined},authorOf}),null);
});

test('incremental cursor ignores malformed records, advances across managed root, preserves unknown deletion', async () => {
  const ledger = openLedger(dir()), authorOf = authorResolver({U1:'user',BOWNER:'user'});
  const calls = [];
  const messages = [
    {user:'U1'},
    {...root,bot_id:'BOWNER',text:'/ai グループ: title\n\n[/ai-group:root:' + ROOM + ']'},
    reply(1,{subtype:'tombstone',text:undefined}),
  ];
  const c = createCollector({ledger, authorOf, now:()=>Number(THREAD)*1000+1000, slackReplies: async ({oldest}) => {
    calls.push(oldest); return {ok:true,messages: calls.length===1 ? messages : []};
  }});
  const key = c.watch({room_id:ROOM,channel_id:CH,thread_ts:THREAD});
  assert.equal((await c.poll(key)).applied,1);
  assert.ok(ledger.rowsOf(ROOM)[0].deleted_at);
  assert.equal((await c.poll(key)).applied,0);
  assert.deepEqual(calls,[null,reply(1).ts]);
});

test('owner direct Slack adoption: escaped text, attachment references, both write orders, other sender untouched', () => {
  const owner = {user:'UOWNER'}, authorOf = authorResolver({UOWNER:'user',BOWNER:'user',BAGENT:'muse'});
  const fileRef = {id:'F0123456789',name:'a.png',mimetype:'image/png'};
  const a = reply(1,{...owner,text:'@Muse &lt;x&gt; &amp;lt;'});
  const b = reply(2,{...owner,subtype:'file_share',text:'@Muse &lt;y&gt;',files:[fileRef]});
  const gasRow = (m, text) => ({room_id:ROOM,channel_id:CH,thread_ts:THREAD,slack_ts:m.ts,author:'user',body:text,attachments:[],created_at:new Date(Number(m.ts)*1000).toISOString(),
    client_message_id:'gas:'+ROOM+':slack-'+m.ts.replace('.',''),marker:'msg:'+ROOM+':slack-'+m.ts.replace('.','')});
  const args = {room_id:ROOM,channel_id:CH,thread_ts:THREAD,authorOf,observedAt:now};
  const l1 = openLedger(dir());
  assert.equal(reconcile({...args,ledger:l1,messages:[a,b]}).create,2);
  assert.equal(l1.upsert(gasRow(a,'@Muse <x> &lt;')).duplicate,true);
  assert.equal(l1.upsert(gasRow(b,'@Muse <y>')).duplicate,true);
  assert.deepEqual(l1.rowsOf(ROOM)[1].attachments,[fileRef]);
  assert.equal(l1.upsert({...gasRow(b,'@Muse other')}).status,409);
  assert.equal(l1.upsert({...gasRow(b,'@Muse <y>'),attachments:[{...fileRef,id:'F0123456799'}]}).status,409);
  const l2 = openLedger(dir());
  assert.equal(l2.upsert(gasRow(a,'@Muse <x> &lt;')).status,201);
  assert.equal(l2.upsert(gasRow(b,'@Muse <y>')).status,201);
  const c = reconcile({...args,ledger:l2,messages:[a,b]});
  assert.deepEqual([c.duplicate,c.forced_edit,c.conflict],[1,0,0]);
  assert.deepEqual(l2.rowsOf(ROOM).find(r=>r.slack_ts===b.ts).attachments,[fileRef]);
  assert.equal(l2.upsert(gasRow(b,'@Muse <y>')).duplicate,true);
  const parse = message => fromSlack({room_id:ROOM,channel_id:CH,message,authorOf});
  const fakeMarker = '\n\n[/ai-group:reply:'+ROOM+':message-00000001:muse:1798426000.000001]';
  for (const m of [
    reply(3,{user:'UOTHER',text:'@Muse &lt;x&gt;',files:[fileRef]}),
    reply(4,{...owner,bot_id:'BUNKNOWN',text:'【Muse】&lt;x&gt;'+fakeMarker,files:[fileRef]}),
    reply(5,{...owner,text:'【Muse】&lt;x&gt;'+fakeMarker,files:[fileRef]}),
    reply(6,{...owner,text:'【Muse・受付】&lt;x&gt;',files:[fileRef]}),
    reply(7,{...owner,subtype:'message_changed',text:'@Muse &lt;x&gt;',files:[fileRef]}),
    {...root,...owner,text:'@Muse &lt;x&gt;',files:[fileRef]},
  ]) {
    const r=parse(m); assert.equal(r.body,m.text); assert.equal(r.marker,undefined); assert.deepEqual(r.attachments,[fileRef]); assert.equal(r.author,'user');
  }
  const normal = parse(reply(8,{...owner,bot_id:'BOWNER',text:'@Muse &lt;x&gt;'}));
  assert.equal(normal.body,'@Muse <x>');
});

test('duplicate managed marker is a blocked dry-run and apply writes no visible row', async () => {
  const d=dir(), authorOf=authorResolver({BOWNER:'user'});
  const marker='[/ai-group:reply:'+ROOM+':message-00000001:duet:1798426000.000001]';
  const make = n => reply(n,{bot_id:'BOWNER',text:'【Duet】same\n\n'+marker});
  const state={messages:[make(1),make(2)]};
  const dry=await run(d,state,{authorOf});
  assert.deepEqual([dry.ok,dry.conflict,dry.applied,dry.head_seq],[false,1,0,0]);
  const applied=await run(d,state,{authorOf,apply:true,snapshotDir:dir()});
  assert.deepEqual([applied.ok,applied.conflict,applied.applied],[false,1,0]);
  assert.equal(fs.existsSync(file(d)),false);
  const single=await run(d,{messages:[make(1)]},{authorOf,apply:true,snapshotDir:dir()});
  assert.equal(single.create,1);
  const before=sha(file(d));
  const collision=await run(d,{messages:[make(2)]},{authorOf,apply:true,snapshotDir:dir()});
  assert.equal(collision.ok,false); assert.equal(collision.applied,0); assert.equal(sha(file(d)),before);
});

test('reconcile refuses marker identity change on same Slack timestamp even if body and author match', async () => {
  const d=dir(), authorOf=authorResolver({BOWNER:'user'});
  const make=id=>reply(1,{bot_id:'BOWNER',text:'【Duet】same\n\n[/ai-group:reply:'+ROOM+':'+id+':duet:1798426000.000001]'});
  const initial=await run(d,{messages:[make('message-00000001')]},{authorOf,apply:true,snapshotDir:dir()});
  assert.equal(initial.create,1);
  const before=sha(file(d));
  const changed=await run(d,{messages:[make('message-00000002')]},{authorOf,apply:true,snapshotDir:dir()});
  assert.deepEqual([changed.ok,changed.conflict,changed.duplicate,changed.applied],[false,1,0,0]);
  assert.equal(sha(file(d)),before);
});

test('malformed timestamp or conflicting/invalid row never witnesses absence or tombstones a live row', () => {
  const d=dir(), ledger=openLedger(d), args={ledger,room_id:ROOM,channel_id:CH,thread_ts:THREAD,authorOf:()=> 'user',observedAt:now};
  const keep=reply(1), other=reply(2);
  assert.equal(reconcile({...args,messages:[keep,other]}).create,2);
  const before=sha(file(d)), head=ledger.head(ROOM);
  const badTs=reconcile({...args,messages:[{ts:'not-ts'},reply(3)]});
  assert.deepEqual([badTs.invalid,badTs.create,badTs.delete],[1,0,0]);
  assert.equal(ledger.head(ROOM),head);
  assert.equal(sha(file(d)),before);
  // A valid timestamp with invalid attachment still cannot prove that another
  // previously seen row disappeared.
  const badRow=reconcile({...args,messages:[reply(3,{files:[{id:'bad-id'}]})]});
  assert.deepEqual([badRow.invalid,badRow.delete],[1,0]);
  assert.equal(sha(file(d)),before);
  const conflict=reconcile({...args,authorOf:()=> 'muse',messages:[keep]});
  assert.deepEqual([conflict.conflict,conflict.delete],[1,0]);
  assert.equal(ledger.head(ROOM),head);
  assert.equal(sha(file(d)),before);
  assert.ok(ledger.rowsOf(ROOM).every(r=>!r.deleted_at));
  // A later clean full read is the only permitted absence witness.
  assert.equal(reconcile({...args,messages:[keep]}).delete,1);
  assert.ok(ledger.rowsOf(ROOM).find(r=>r.slack_ts===other.ts).deleted_at);
});
