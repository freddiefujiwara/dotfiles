import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createJournalModel,latestId} from '../prototype/whiteboard/unified-journal.mjs';
import {openPrototypeWriter as open} from '../prototype/whiteboard/durable-writer.mjs';

const source=fs.readFileSync(new URL('../.bin/whiteboard-server.mjs',import.meta.url),'utf8');
const start=source.indexOf('function validate(s)'),end=source.indexOf('\nconst clients',start);
assert.ok(start>=0&&end>start);
const validate=vm.runInNewContext(source.slice(start,end)+'\nvalidate');
const normalize=b=>JSON.parse(JSON.stringify(validate(b)));
const model=createJournalModel(normalize);
const generation='a'.repeat(64),id=n=>n.toString(16).padStart(64,'0'),opId=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const board=text=>({schema:1,demo:true,objects:[{id:'text',type:'text',x:0,y:0,w:100,h:20,text}]});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const genesis=(records=[],tombstones=[])=>model.initialize({complete:true,generation,records,tombstones}).envelope;
const anchor=e=>({generation:e.state.generation,seq:e.state.seq,digest:e.digest});
const cmd=(head,type,id,n,extra)=>({generation,opId:opId(n),expectedSeq:head.state.seq,expectedDigest:head.digest,type,id,...extra});
const publish=(w,num,text)=>cmd(w.status().head,'publish',id(num),num,{board:board(text),evictId:null});
const result=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.envelope;};
const failure=(r,error)=>assert.deepEqual(r,{ok:false,error});
function fixture(t,init=genesis(),opts={}){
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-writer-'));
 const opens=[];
 const make=(options={})=>{const w=open({directory,model,anchor:anchor(init),...options});opens.push(w);return w;};
 t.after(()=>{for(const w of opens.reverse())w.close();fs.rmSync(directory,{recursive:true,force:true});});
 return {directory,init,make,w:make({initial:init,...opts}),read:()=>JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8'))};
}
function projection(initial){
 let head=initial;
 const committed=new Map();
 return row=>{
  const r=model.apply(head,row.op);assert.equal(r.ok,true);
  if(!r.duplicate){head=r.envelope;committed.set(row.op.opId,r.envelope.digest);}
  return {generation,receipt:r.receipt,digest:committed.get(row.op.opId)};
 };
}
test('pinned model is byte-identical to coordinated GAS ordered-tail candidate',()=>{
 const pin=fs.readFileSync(new URL('../prototype/whiteboard/unified-journal.mjs',import.meta.url));
 assert.equal(createHash('sha256').update(pin).digest('hex'),'cfc799fb7cf13250103a98be8e745ee9e1f11abc87abeb02da8448ab34de14af');
});
test('commit synchronously persists ordered journal and outbox before notifying',t=>{
 let f;const calls=[];
 f=fixture(t,genesis(),{notify:r=>{
  const disk=f.read().data;
  assert.equal(disk.head.digest,r.envelope.digest);
  assert.deepEqual(disk.journal.at(-1).receipt,r.receipt);
  assert.equal(Object.hasOwn(disk,'latestId'),false);
  assert.equal(Object.hasOwn(disk.head.state,'latestId'),false);
  assert.equal(Object.hasOwn(disk.head.state,'liveId'),false);
  assert.equal(Object.hasOwn(r.receipt,'latestId'),false);
  assert.equal(Object.hasOwn(r.receipt,'liveId'),false);
  assert.equal(disk.ackedSeq,0);calls.push(r.receipt.seq);
 }});
 const p=publish(f.w,1,'first'),e1=result(f.w.apply(p));
 assert.deepEqual(calls,[1]);assert.equal(f.w.status().pending,1);
 assert.equal(f.w.apply(p).duplicate,true);assert.deepEqual(calls,[1]);
 failure(f.w.apply({...p,board:board('other')}),'operation id conflict');
 const e2=result(f.w.apply(cmd(e1,'edit',id(1),2,{expectedVersion:1,board:board('edited')})));
 assert.equal(latestId(e2),id(1));assert.equal(f.w.status().latestId,id(1));assert.equal(e2.state.records[0].version,2);
 assert.deepEqual(calls,[1,2]);
 const status=f.w.status();status.head.state.records.length=0;assert.equal(f.w.status().head.state.records.length,1);
});
test('unknown GAS reply leaves outbox durable; restart replays exact op without duplication',async t=>{
 const f=fixture(t),r=f.w.apply(publish(f.w,1,'a')),remote=projection(f.init);
 const next=result(f.w.apply(publish(f.w,2,'b')));
 failure(await f.w.flushOne(row=>{remote(row);throw Error('response lost');}),'outbox delivery unconfirmed');
 failure(await f.w.flushOne(async()=>{throw Error('async network error');}),'outbox delivery unconfirmed');
 assert.equal(f.w.status().pending,2);
 f.w.close();
 const reopened=f.make({anchor:anchor(r.envelope)});
 assert.deepEqual(reopened.status().head,next);
 assert.deepEqual(await reopened.flushOne(remote),{ok:true,ackedSeq:1});
 assert.deepEqual(await reopened.flushOne(remote),{ok:true,ackedSeq:2});
 assert.deepEqual(await reopened.flushOne(remote),{ok:true,empty:true});
 reopened.close();
 const again=f.make({anchor:anchor(next)});
 assert.equal(again.status().pending,0);assert.equal(again.status().ackedSeq,2);
});
test('real local persistence faults stop writer, preserve old commit or recover newly committed exact retry',t=>{
 for(const stage of ['beforeRename','afterRename','afterSync']){
  let armed=false;const calls=[];
  const f=fixture(t,genesis(),{notify:r=>calls.push(r),fault:s=>{if(armed&&s===stage)throw Error('synthetic fault');}});
  const op=publish(f.w,1,'a');armed=true;
  failure(f.w.apply(op),'commit unconfirmed');assert.equal(f.w.status().stopped,true);assert.deepEqual(calls,[]);
  failure(f.w.apply(op),'writer stopped');f.w.close();
  const restarted=f.make();
  const r=restarted.apply(op);
  assert.equal(r.ok,true);assert.equal(r.duplicate,stage!=='beforeRename');
  assert.equal(restarted.status().pending,1);
  assert.equal(restarted.status().latestId,id(1));
 }
});
test('one in-flight outbox send, exact acknowledgements, and concurrent local append',async t=>{
 const f=fixture(t),remote=projection(f.init);result(f.w.apply(publish(f.w,1,'a')));
 let release,entered;const started=new Promise(r=>entered=r);
 const first=f.w.flushOne(row=>{entered();return new Promise(r=>{release=()=>r(remote(row));});});
 await started;
 failure(await f.w.flushOne(remote),'outbox busy');
 result(f.w.apply(publish(f.w,2,'b')));release();
 assert.deepEqual(await first,{ok:true,ackedSeq:1});
 assert.equal(f.w.status().pending,1);
 for(const bad of [null,{generation:'bad',receipt:{},digest:'bad'}]){
  failure(await f.w.flushOne(()=>bad),'outbox acknowledgement unconfirmed');
 }
 failure(await f.w.flushOne(row=>({...remote(row),digest:'bad'})),'outbox acknowledgement unconfirmed');
 assert.equal(f.w.status().pending,1);
 assert.deepEqual(await f.w.flushOne(remote),{ok:true,ackedSeq:2});
});
test('backpressure leaves receipt history intact; notification failure never rolls back a commit',async t=>{
 const f=fixture(t,genesis(),{maxPending:1,notify:()=>{throw Error('notification');}});
 const first=publish(f.w,1,'a');result(f.w.apply(first));
 failure(f.w.apply(publish(f.w,2,'b')),'outbox full');
 assert.equal(f.w.apply(first).duplicate,true);
 assert.deepEqual(await f.w.flushOne(projection(f.init)),{ok:true,ackedSeq:1});
 result(f.w.apply(publish(f.w,2,'b')));
 assert.equal(f.w.status().head.state.seq,2);
});
test('failed durable acknowledgement remains pending and can be retried after restart',async t=>{
 let armed=false;const f=fixture(t,genesis(),{fault:s=>{if(armed&&s==='beforeRename')throw Error('ack write fail');}});
 const remote=projection(f.init);result(f.w.apply(publish(f.w,1,'a')));armed=true;
 failure(await f.w.flushOne(remote),'commit unconfirmed');assert.equal(f.w.status().stopped,true);f.w.close();
 const reopened=f.make();assert.equal(reopened.status().pending,1);
 assert.deepEqual(await reopened.flushOne(remote),{ok:true,ackedSeq:1});
});
test('closed while sending prevents ack mutation and stops all writes',async t=>{
 const f=fixture(t),remote=projection(f.init);const op=publish(f.w,1,'a');result(f.w.apply(op));
 let release;const p=f.w.flushOne(row=>new Promise(r=>{release=()=>r(remote(row));}));
 f.w.close();release();
 failure(await p,'writer stopped');failure(await f.w.flushOne(remote),'writer stopped');failure(f.w.apply(op),'writer stopped');
 assert.equal(f.make().status().pending,1);
});
test('exclusive local owner, initialization and rollback fence refuse stale or corrupt state',t=>{
 const f=fixture(t);
 assert.throws(()=>f.make(),/EEXIST/);
 const oldPacket=f.read(),e1=result(f.w.apply(publish(f.w,1,'a')));f.w.close();
 assert.throws(()=>f.make({initial:f.init}),/manifest already exists/);
 assert.throws(()=>f.make({anchor:{...anchor(e1),generation:id(3)}}),/rollback anchor/);
 assert.throws(()=>f.make({anchor:{...anchor(e1),seq:2}}),/rollback anchor/);
 const file=path.join(f.directory,'manifest.json'),newPacket=f.read();
 fs.writeFileSync(file,JSON.stringify(oldPacket));
 assert.throws(()=>f.make({anchor:anchor(e1)}),/rollback anchor/);
 // A rehashed but tampered journal is also rejected by replay.
 const malformed=structuredClone(newPacket);malformed.data.journal[0]=null;malformed.digest=hash(malformed.data);
 fs.writeFileSync(file,JSON.stringify(malformed));assert.throws(()=>f.make(),/invalid durable manifest/);
 const bad=structuredClone(newPacket);bad.data.journal[0].digest=id(7);bad.digest=hash(bad.data);
 fs.writeFileSync(file,JSON.stringify(bad));assert.throws(()=>f.make(),/invalid durable manifest/);
 const corrupt=structuredClone(newPacket);corrupt.digest=id(6);
 fs.writeFileSync(file,JSON.stringify(corrupt));assert.throws(()=>f.make(),/invalid durable manifest/);
 fs.writeFileSync(file,JSON.stringify(newPacket));
 assert.equal(f.make({anchor:anchor(e1)}).status().head.digest,e1.digest);
});
test('bootstrap requires private explicit synthetic dir and trusted genesis anchor',t=>{
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-writer-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const init=genesis(),opts={directory,model,anchor:anchor(init)};
 assert.throws(()=>open({...opts,directory:os.tmpdir()}),/private synthetic/);
 assert.throws(()=>open({...opts,maxPending:0}),/private synthetic/);
 assert.throws(()=>open(opts),/invalid bootstrap/);
 assert.throws(()=>open({...opts,initial:init,anchor:{...anchor(init),digest:id(8)}}),/invalid bootstrap/);
 const w=open({...opts,initial:init});w.close();
});
test('capacity, tombstones and stale CAS remain unchanged across restart',t=>{
 const records=Array.from({length:20},(_,i)=>{const b=normalize(board('r'+i));return {id:hash(b),contentId:hash(b),version:1,order:100+i,inserted:false,board:b};});
 const dead={id:id(77),kind:'legacy',marker:'1'},init=genesis(records,[dead]),f=fixture(t,init);
 failure(f.w.apply(publish(f.w,22,'new')),'history capacity');
 const p=cmd(init,'publish',id(22),22,{board:board('new'),evictId:records[0].id}),e1=result(f.w.apply(p));
 failure(f.w.apply(cmd(init,'edit',records[0].id,24,{expectedVersion:1,board:board('stale')})),'snapshot conflict');
 f.w.close();const w=f.make({anchor:anchor(e1)});
 assert.equal(w.status().head.state.records.length,20);
 assert.deepEqual(w.status().head.state.tombstones,[dead,{id:records[0].id,kind:'evicted',marker:opId(22)}]);
 failure(w.apply(publish(w,77,'revive')),'id unavailable');
});

test('unclean child exit after fsync blocks unsafe takeover and recovers exact operation after proven test-only owner exit',t=>{
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-writer-'));
 let writer; t.after(()=>{writer?.close();fs.rmSync(directory,{recursive:true,force:true});});
 const init=genesis(),op=cmd(init,'publish',id(1),1,{board:normalize(board('a')),evictId:null});
 const child=spawnSync(process.execPath,['--input-type=module','-e',`
  import {createJournalModel,latestId} from ${JSON.stringify(new URL('../prototype/whiteboard/unified-journal.mjs',import.meta.url).href)};
  import {openPrototypeWriter} from ${JSON.stringify(new URL('../prototype/whiteboard/durable-writer.mjs',import.meta.url).href)};
  const [directory,initial,anchor,op]=JSON.parse(process.argv[1]);
  const model=createJournalModel(board=>board);
  let armed=false;
  const writer=openPrototypeWriter({directory,initial,anchor,model,fault:stage=>{if(armed&&stage==='afterSync')process.exit(23);}});
  armed=true;writer.apply(op);process.exit(99);
 `,JSON.stringify([directory,init,anchor(init),op])],{encoding:'utf8'});
 assert.equal(child.status,23,child.stderr);
 assert.throws(()=>open({directory,model,anchor:anchor(init)}),/EEXIST/);
 // ONLY this owned synthetic lock, and only after spawnSync proves that
 // child has exited. Production stale-lock recovery is not implemented.
 fs.unlinkSync(path.join(directory,'writer.lock'));
 writer=open({directory,model,anchor:anchor(init)});
 assert.equal(writer.apply(op).duplicate,true);
 assert.equal(writer.status().pending,1);
 assert.equal(writer.status().latestId,id(1));
});

test('latest is only the chronological tail across publish, insert, edit, deletion and durable replay including empty',async t=>{
 const f=fixture(t),remote=projection(f.init);
 const check=(ids,orders)=>{
  const {head,latestId:current}=f.w.status();
  assert.deepEqual(head.state.records.map(r=>r.id),ids);
  assert.deepEqual(head.state.records.map(r=>r.order),orders);
  assert.equal(current,ids.at(-1)??null);
  assert.equal(latestId(head),current);
  const disk=f.read().data;
  assert.equal(Object.hasOwn(disk,'latestId'),false);
  for(const e of [disk.genesis,disk.head]){
   assert.deepEqual(Object.keys(e).sort(),['digest','state']);
   assert.deepEqual(Object.keys(e.state).sort(),['generation','receipts','records','seq','tombstones']);
   assert.ok(e.state.receipts.every(r=>!Object.hasOwn(r,'latestId')&&!Object.hasOwn(r,'liveId')));
  }
  assert.ok(disk.journal.every(j=>!Object.hasOwn(j.receipt,'latestId')&&!Object.hasOwn(j.receipt,'liveId')));
 };
 check([],[]);
 const append=publish(f.w,1,'old');result(f.w.apply(append));check([id(1)],[1]);
 result(f.w.apply(cmd(f.w.status().head,'insert',id(2),2,{board:board('inserted')})));check([id(1),id(2)],[1,2]);
 result(f.w.apply(cmd(f.w.status().head,'edit',id(1),3,{expectedVersion:1,board:board('historical edit')})));check([id(1),id(2)],[1,2]);
 result(f.w.apply(cmd(f.w.status().head,'edit',id(2),4,{expectedVersion:1,board:board('latest edit')})));check([id(1),id(2)],[1,2]);
 result(f.w.apply(publish(f.w,5,'newest')));check([id(1),id(2),id(5)],[1,2,3]);
 result(f.w.apply(cmd(f.w.status().head,'delete',id(1),6,{expectedVersion:2})));check([id(2),id(5)],[2,3]);
 result(f.w.apply(cmd(f.w.status().head,'delete',id(5),7,{expectedVersion:1})));check([id(2)],[2]);
 result(f.w.apply(cmd(f.w.status().head,'delete',id(2),8,{expectedVersion:2})));check([],[]);
 const empty=f.w.status().head;
 const duplicate=f.w.apply(append);assert.equal(duplicate.duplicate,true);assert.equal(latestId(duplicate.envelope),null);check([],[]);
 f.w.close();
 const reopened=f.make({anchor:anchor(empty)});assert.equal(reopened.status().latestId,null);assert.equal(reopened.status().pending,8);
 // Lost reply at the first record remains queued, and a reply that tries to
 // provide a separately chosen latest ID cannot acknowledge the operation.
 failure(await reopened.flushOne(row=>({...remote(row),receipt:{...row.receipt,latestId:id(1)}})),'outbox acknowledgement unconfirmed');
 for(let i=1;i<=8;i++)assert.deepEqual(await reopened.flushOne(remote),{ok:true,ackedSeq:i});
 assert.deepEqual(reopened.status().head,empty);assert.equal(reopened.status().latestId,null);
 const republish=publish(reopened,9,'after empty');result(reopened.apply(republish));assert.equal(reopened.status().latestId,id(9));
});

test('a durable manifest cannot carry an independently persisted latest field even with recalculated digests',t=>{
 const f=fixture(t),file=path.join(f.directory,'manifest.json'),original=f.read();f.w.close();
 const packet=structuredClone(original);packet.data.genesis.latestId=id(1);packet.data.head.latestId=id(1);packet.digest=hash(packet.data);
 fs.writeFileSync(file,JSON.stringify(packet));assert.throws(()=>f.make(),/invalid durable manifest/);
 const statePacket=structuredClone(original);for(const e of [statePacket.data.genesis,statePacket.data.head]){
  e.state.liveId=id(1);e.digest=hash(e.state);
 }
 statePacket.digest=hash(statePacket.data);fs.writeFileSync(file,JSON.stringify(statePacket));assert.throws(()=>f.make(),/invalid durable manifest/);
 fs.writeFileSync(file,JSON.stringify(original));assert.equal(f.make().status().latestId,null);
});
test('pinned cutover genesis is verified independently of a later valid anchor and never rewrites a wrong manifest',t=>{
 const f=fixture(t);const next=result(f.w.apply(publish(f.w,1,'after genesis')));f.w.close();const before=f.read();
 assert.throws(()=>f.make({anchor:anchor(next),expectedGenesisDigest:id(999)}),/rollback anchor mismatch/);assert.deepEqual(f.read(),before);
 const reopened=f.make({anchor:anchor(next),expectedGenesisDigest:f.init.digest});assert.deepEqual(reopened.status().head,next);reopened.close();
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-writer-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 assert.throws(()=>open({directory,model,initial:f.init,anchor:anchor(f.init),expectedGenesisDigest:id(999)}),/invalid bootstrap or anchor/);
 assert.equal(fs.existsSync(path.join(directory,'manifest.json')),false);
});
