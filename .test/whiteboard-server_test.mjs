import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const key = 'k'.repeat(40);
const token = 'v'.repeat(40);
const now = 1_800_000_000_000;
const postId = '00000000-0000-4000-8000-000000000001';
const nextId = '00000000-0000-4000-8000-000000000002';
const scene = { schema: 1, demo: true, objects: [] };
const rect = { id: 'sample', type: 'rect', x: 0, y: 0, w: 20, h: 20 };
const updated = { ...scene, orientation: 'portrait' };
const forbidden = { ok: false, error: 'forbidden' };
let instance = 0;

// Capture the production request function at registration. No server listens,
// and each import has separate state, synthetic keys, and a temporary home.
async function fixture(t, archive = () => assert.fail('unexpected archive request'), envPatch = {}, initial = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-unit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const settings = path.join(home, '.config', 'whiteboard');
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(path.join(settings, 'write-key'), key);
  fs.writeFileSync(path.join(settings, 'view-token'), token);
  const dataDir=path.join(home,'.local/share/whiteboard');fs.mkdirSync(dataDir,{recursive:true});
  if(initial.queue)fs.writeFileSync(path.join(dataDir,'history-outbox.json'),JSON.stringify(initial.queue));
  if(initial.frozen)fs.writeFileSync(path.join(dataDir,'legacy-write-fence'),'synthetic fence');
  t.mock.method(os, 'homedir', () => home);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => {});
  // Isolate even when the calling shell has real endpoint/sync settings.
  const config = { ...process.env, WHITEBOARD_HISTORY_ENDPOINT: 'https://archive.invalid/' };
  delete config.WHITEBOARD_SYNC_FILE;
  delete config.WHITEBOARD_TRANSPORT_SCOPE;delete config.WHITEBOARD_LEGACY_WRITE_FROZEN;Object.assign(config,envPatch);
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(url, 'https://archive.invalid/');
    const result = await archive(JSON.parse(body));
    return { ok: true, json: async () => result };
  });
  const realEnv = process.env;
  let handle,listenCallback;
  t.mock.method(http, 'createServer', listener => {
    handle = listener;
    return { listen(port,host,callback) {listenCallback=callback;} };
  });
  const source = new URL('../.bin/whiteboard-server.mjs', import.meta.url);
  source.searchParams.set('fixture', ++instance);
  t.after(() => { process.env = realEnv; });
  process.env = config;
  await import(source.href);

  async function call(method, url, body) {
    const listeners = new Map();
    const req = { method, url, on: (name, fn) => listeners.set(name, fn) };
    let code;
    let payload;
    let ended = false;
    const res = {
      setHeader() {},
      writeHead(status) { code = status; },
      end(text) { payload = JSON.parse(text); ended = true; },
    };
    handle(req, res);
    if (method === 'POST') {
      listeners.get('data')(JSON.stringify(body));
      await listeners.get('end')();
    }
    assert.equal(ended, true, 'request function must finish its response');
    return { code, payload };
  }

  return {
    home,listen:()=>listenCallback(),
    read: () => call('GET', `/?t=${token}`),
    get: url => call('GET', url),
    post: body => call('POST', '/', body),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function publish(overrides = {}) {
  return { action: 'publish_view', token, postId, submittedAt: now - 20, board: scene, ...overrides };
}

test('request function enforces reader and writer credentials for their own routes', async t => {
  const { get, post, read } = await fixture(t);
  assert.deepEqual(await get('/'), { code: 404, payload: { ok: false, error: 'not found' } });
  assert.deepEqual(await get(`/?t=${key}`), { code: 404, payload: { ok: false, error: 'not found' } });
  for (const body of [
    { board: scene },
    { board: scene, key: token },
    { board: scene, key: [key] },
    { action: 'read_view', token: key },
    { action: 'history_list', token: key },
    { action: 'publish_view', key, board: scene },
  ]) {
    assert.deepEqual(await post(body), { code: 403, payload: forbidden });
  }
  assert.deepEqual(await read(), { code: 200, payload: { ok: false, error: 'empty' } });
  assert.equal((await post({ key, board: scene })).code, 200);
  assert.deepEqual((await read()).payload.board, scene);
});

test('request function rejects invalid board fields and leaves the live board unchanged', async t => {
  const { post, read } = await fixture(t);
  await post({ key, board: scene });
  const before = await read();
  const badBoards = [
    ['schema', { ...scene, schema: 2 }],
    ['orientation', { ...scene, orientation: 'diagonal' }],
    ['more than 50 objects', { ...scene, objects: Array.from({ length: 51 }, (_, i) => ({ ...rect, id: `item-${i}` })) }],
    ['duplicate IDs', { ...scene, objects: [rect, rect] }],
    ['out-of-range geometry', { ...scene, objects: [{ ...rect, x: 1801 }] }],
    ['zero width', { ...scene, objects: [{ ...rect, w: 0 }] }],
    ['invalid color', { ...scene, objects: [{ ...rect, color: '#abc' }] }],
    ['long text', { ...scene, objects: [{ ...rect, text: 't'.repeat(201) }] }],
    ['invalid image', { ...scene, objects: [{ ...rect, type: 'image', src: 'not an image' }] }],
  ];
  for (const [name, board] of badBoards) {
    assert.deepEqual(await post({ key, board }), { code: 400, payload: { ok: false, error: 'invalid request' } }, name);
    assert.deepEqual(await read(), before, `${name}: board and revision must not change`);
  }
});

test('publish retries are idempotent and conflicting or superseded requests cannot change the board', async t => {
  const { post, read } = await fixture(t);
  const first = await post(publish());
  assert.equal(first.code, 200);
  const { rev } = first.payload;
  assert.ok(rev);
  assert.deepEqual(await post(publish()), { code: 200, payload: { ok: true, rev, duplicate: true } });
  for (const override of [{ board: updated }, { submittedAt: now - 19 }]) {
    assert.deepEqual(await post(publish(override)), { code: 409, payload: { ok: false, error: 'post id conflict' } });
  }
  for (const submittedAt of [now - 21, now - 20]) {
    assert.deepEqual(await post(publish({ postId: nextId, submittedAt, board: updated })), {
      code: 200, payload: { ok: true, rev, superseded: true },
    });
  }
  for (const override of [{ postId: 'invalid' }, { submittedAt: 0 }, { submittedAt: now + 60001 }]) {
    assert.deepEqual(await post(publish(override)), { code: 400, payload: { ok: false, error: 'invalid post' } });
  }
  assert.deepEqual((await read()).payload, { ok: true, rev, board: scene, serverTime: now });
  const next = await post(publish({ postId: nextId, submittedAt: now - 19, board: updated }));
  assert.equal(next.code, 200);
  assert.ok(Number(next.payload.rev) > Number(rev), 'same-clock writes must advance the revision');
});

test('an in-flight history restore blocks competing writes and releases the guard on rejection', async t => {
  const entered = deferred();
  const release = deferred();
  const { post, read } = await fixture(t, async body => {
    entered.resolve(body.action);
    await release.promise;
    return { ok: false, error: 'history restore changed' };
  });
  const { payload: { rev } } = await post({ key, board: scene });
  const id = createHash('sha256').update(JSON.stringify(scene)).digest('hex');
  const restore = post({ action: 'history_restore_live', token, id, expectedContentId: id, expectedRev: rev, expectedTombstone: '1' });
  try {
    assert.equal(await Promise.race([entered.promise, restore.then(() => 'restore ended early')]), 'history_restore_live');
    assert.deepEqual(await post({ key, board: updated }), { code: 409, payload: { ok: false, error: 'history restoration in progress' } });
    assert.equal((await read()).payload.rev, rev);
  } finally {
    release.resolve();
    assert.deepEqual(await restore, { code: 200, payload: { ok: false, error: 'history restore changed' } });
  }
  assert.equal((await post({ key, board: updated })).code, 200);
  assert.deepEqual((await read()).payload.board, updated);
});

test('authenticated legacy transport discovery and durable operator freeze latch reject every old mutation',async t=>{
 const scope='a'.repeat(64),f=await fixture(t,()=>assert.fail('no archive mutations'),{WHITEBOARD_TRANSPORT_SCOPE:scope});
 assert.deepEqual(await f.post({action:'transport_mode',token:key}),{code:403,payload:forbidden});
 assert.deepEqual((await f.post({action:'transport_mode',token})).payload,{ok:true,mode:'legacy',generation:null,scope});
 assert.equal((await f.post({key,board:scene})).code,200);const before=await f.read();
 const marker=path.join(f.home,'.local/share/whiteboard/legacy-write-fence');fs.writeFileSync(marker,'synthetic operator fence');
 assert.deepEqual((await f.post({action:'transport_mode',token})).payload,{ok:true,mode:'frozen',generation:null,scope});
 for(const body of [{key,board:updated},...['publish_view','write_view','prepare_history_delete','history_update','history_prepare_edit','history_restore_info','history_restore_live','insert_history','delete_history','show_history'].map(action=>({action,token,board:updated,id:'a'.repeat(64)}))]){
  assert.deepEqual(await f.post(body),{code:409,payload:{ok:false,error:'legacy writer fenced'}});
 }
 assert.deepEqual(await f.post({action:'delete_history',token:'wrong'}),{code:403,payload:forbidden});
 fs.unlinkSync(marker);assert.equal((await f.post({key,board:updated})).code,409);assert.deepEqual(await f.read(),before);
});
test('missing scope is refused without changing legacy writes; explicit freeze needs no marker',async t=>{
 const f=await fixture(t);assert.deepEqual(await f.post({action:'transport_mode',token}),{code:409,payload:{ok:false,error:'transport scope unavailable'}});
 assert.equal((await f.post({key,board:scene})).code,200);
});
test('a history mutation awaited before fence cannot enqueue after fence is observed',async t=>{
 const entered=deferred(),release=deferred(),id=createHash('sha256').update(JSON.stringify(scene)).digest('hex');
 const f=await fixture(t,async b=>{assert.equal(b.action,'history_get');entered.resolve();await release.promise;return {ok:true,editable:true,entry:{id,rev:'1',board:scene}};});
 const pending=f.post({action:'history_update',token,id,expectedContentId:id,board:updated});
 await entered.promise;fs.writeFileSync(path.join(f.home,'.local/share/whiteboard/legacy-write-fence'),'synthetic fence');
 release.resolve();assert.deepEqual(await pending,{code:409,payload:{ok:false,error:'legacy writer fenced'}});
 assert.equal(fs.existsSync(path.join(f.home,'.local/share/whiteboard/history-outbox.json')),false);
});

test('old persisted queue cannot project before port ownership and stays intact under a startup freeze',async t=>{
 const id=createHash('sha256').update(JSON.stringify(scene)).digest('hex'),contentId=createHash('sha256').update(JSON.stringify(updated)).digest('hex');
 const job={expected:id,entry:{id,rev:'1',contentId,board:updated}};
 const entered=deferred();let count=0;
 const f=await fixture(t,b=>{count++;assert.equal(b.action,'history_update');assert.equal(b.id,id);entered.resolve();return {ok:true,entry:{id,contentId}};},{},{queue:[job]});
 const file=path.join(f.home,'.local/share/whiteboard/history-outbox.json');
 await new Promise(r=>setTimeout(r,20));assert.equal(count,0);assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),[job]);
 f.listen();await Promise.race([entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('queue not started')),1000))]);
 for(let i=0;i<100&&JSON.parse(fs.readFileSync(file,'utf8')).length;i++)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),[]);assert.equal(count,1);
});
test('startup with operator marker never drains the old queue or silently discards its bytes',async t=>{
 const id=createHash('sha256').update(JSON.stringify(scene)).digest('hex'),job={expected:id,entry:{id,rev:'1',contentId:id,board:scene}},scope='a'.repeat(64);
 const f=await fixture(t,()=>assert.fail('frozen queue must not contact GAS'),{WHITEBOARD_TRANSPORT_SCOPE:scope},{queue:[job],frozen:true});
 f.listen();await new Promise(r=>setTimeout(r,20));assert.deepEqual((await f.post({action:'transport_mode',token})).payload,{ok:true,mode:'frozen',generation:null,scope});
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home,'.local/share/whiteboard/history-outbox.json'),'utf8')),[job]);
});
