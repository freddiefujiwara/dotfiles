import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {witnessKeyId} from '../prototype/whiteboard/production-witness.mjs';
import {cutoverDirectoryDigest} from '../prototype/whiteboard/cutover-rehearsal-admission.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createJournalModel,latestId} from '../prototype/whiteboard/unified-journal.mjs';
import {normalize as daemonNormalize} from '../prototype/whiteboard/normalize-board.mjs';

const normalize=daemonNormalize;
const model=createJournalModel(normalize);
const serverFile=fileURLToPath(new URL('../.bin/whiteboard-unified-server.mjs',import.meta.url));
const generation='a'.repeat(64),key='journal-internal-'.padEnd(48,'k'),viewToken='synthetic-view-'.padEnd(48,'v');
const id=n=>n.toString(16).padStart(64,'0'),opId=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const board=text=>({schema:1,demo:true,objects:[{id:'title',type:'text',x:0,y:0,w:100,h:20,text}]});
const snapshot={generation,records:[],tombstones:[],complete:true};
const genesis=model.initialize(snapshot).envelope;
const command=(head,type,id,n,extra)=>({generation,opId:opId(n),expectedSeq:head.state.seq,expectedDigest:head.digest,type,id,...extra});
const publish=(head,n,text)=>command(head,'publish',id(n),n,{board:board(text),evictId:null});
const result=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.envelope;};
const localFetch=(url,opts={})=>fetch(url,{...opts,signal:opts.signal??AbortSignal.timeout(1500)});
async function eventually(fn,description='condition',ms=7000){
 const deadline=Date.now()+ms;let last;
 while(Date.now()<deadline){
  try{last=await fn();if(last)return last;}catch(e){last=e;}
  await sleep(30);
 }
 assert.fail(description+' not satisfied: '+(last instanceof Error?last.message:JSON.stringify(last)));
}
async function listen(s){s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;}
async function freePort(){const s=createServer();const port=await listen(s);await new Promise(r=>s.close(r));return port;}

// Synthetic independent GAS projection. It stores its own confirmed chain,
// exact receipt/digest pairs (including duplicate replies), and explicit FIFO
// fallback operations. Nothing contacts a real service.
async function mockGas(){
 const state={confirmed:null,claimedOwner:null,releasedClaim:null,loseReleaseResponse:false,pending:[],blocked:null,revision:0,requests:[],projects:[],acks:new Map(),
   readPatch:null,hold:false,badAck:false,loseResponse:false,refuseProjection:false,waiters:[]};
 const read=owner=>{
  if(!state.confirmed)return {ok:false,error:'journal not initialized'};
  let preview=state.confirmed,blocked=null;
  for(const op of state.pending){const r=model.apply(preview,op);if(!r.ok){blocked={opId:op.opId,error:r.error};break;}preview=r.envelope;}
  state.blocked=blocked;
  return {ok:true,generation,authority:'distributor',mode:'staging-isolated',confirmed:state.confirmed,
    latestId:latestId(state.confirmed),revision:state.revision,pending:state.pending,pendingCount:state.pending.length,blocked:state.blocked,
    claimed:state.claimedOwner!==null,claimedOwner:state.claimedOwner===owner?owner:null,
    preview:{records:preview.state.records,latestId:latestId(preview),expectedSeq:preview.state.seq,expectedDigest:preview.digest,provisional:state.pending.length>0},
    ...state.readPatch};
 };
 const respond=(res,value)=>{if(!res.destroyed)res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));};
 const remote=createServer(async(req,res)=>{
  let raw='';for await(const buf of req)raw+=buf;
  let body;try{body=JSON.parse(raw);}catch{return respond(res,{ok:false,error:'invalid request'});}
  state.requests.push(body);
  if(body.key!==key||body.generation!==generation)return respond(res,{ok:false,error:'unified forbidden'});
  if(body.action==='journal_read')return respond(res,read(body.owner));
  if(body.action==='journal_claim'){
   if(typeof body.owner!=='string'||!/^([0-9a-f]{8}-){1}[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.owner))return respond(res,{ok:false,error:'invalid writer owner'});
   if(state.claimedOwner!==null&&state.claimedOwner!==body.owner)return respond(res,{ok:false,error:'writer already claimed'});
   const duplicate=state.claimedOwner===body.owner;state.claimedOwner=body.owner;
   return respond(res,{ok:true,generation,claimedOwner:body.owner,duplicate});
  }
  if(body.action==='journal_release'){
   if(state.claimedOwner===null){
    const prior=state.releasedClaim,duplicate=prior?.owner===body.owner&&prior?.seq===body.expectedSeq&&prior?.digest===body.expectedDigest;
    return respond(res,duplicate?{ok:true,generation,claimedOwner:null,duplicate:true}:{ok:false,error:'writer claim required'});
   }
   if(state.claimedOwner!==body.owner)return respond(res,{ok:false,error:'writer claim required'});
   if(state.pending.length||!state.confirmed||body.expectedSeq!==state.confirmed.state.seq||body.expectedDigest!==state.confirmed.digest)return respond(res,{ok:false,error:'writer release not settled'});
   state.releasedClaim={owner:body.owner,seq:body.expectedSeq,digest:body.expectedDigest};state.claimedOwner=null;
   if(state.loseReleaseResponse){state.loseReleaseResponse=false;return res.destroy();}
   return respond(res,{ok:true,generation,claimedOwner:null,duplicate:false});
  }
  if(['journal_init','journal_project'].includes(body.action)&&(!state.claimedOwner||state.claimedOwner!==body.owner))return respond(res,{ok:false,error:'writer claim required'});
  if(body.action==='journal_init'){
   const r=model.initialize(body.snapshot);
   if(!r.ok)return respond(res,r);
   if(state.confirmed&&state.confirmed.state.seq!==0)return respond(res,{ok:false,error:'journal already initialized'});
   state.confirmed=r.envelope;return respond(res,read(body.owner));
  }
  if(body.action==='journal_project'){
   state.projects.push(body);
   if(state.hold)await new Promise(resolve=>state.waiters.push(resolve));
   if(state.refuseProjection)return respond(res,{ok:false,error:'busy'});
   const r=model.apply(state.confirmed,body.op);
   if(!r.ok)return respond(res,r);
   const digest=r.duplicate?state.acks.get(body.op.opId):r.envelope.digest;
   if(digest!==body.digest||JSON.stringify(r.receipt)!==JSON.stringify(body.receipt))return respond(res,{ok:false,error:'projection receipt mismatch'});
   if(!r.duplicate){state.confirmed=r.envelope;state.acks.set(body.op.opId,digest);state.revision++;}
   if(state.pending[0]?.opId===body.op.opId){state.pending.shift();state.revision++;}
   if(state.loseResponse){state.loseResponse=false;return res.destroy();}
   return respond(res,{ok:true,generation,receipt:r.receipt,digest:state.badAck?'0'.repeat(64):digest,duplicate:r.duplicate,
     confirmed:state.confirmed,revision:state.revision,pendingCount:state.pending.length});
  }
  return respond(res,{ok:false,error:'invalid unified action'});
 });
 const port=await listen(remote);
 return {state,url:'http://127.0.0.1:'+port,
   release(){state.hold=false;for(const resolve of state.waiters.splice(0))resolve();},
   async close(){this.release();remote.closeAllConnections();await new Promise(resolve=>remote.close(resolve));}
 };
}

async function fixture(t,{primed=false,configPatch={},envPatch={},remotePatch={},sharedGas,directoryPrefix='whiteboard-unified-',configFactory}={}){
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),directoryPrefix));
 const gas=sharedGas??await mockGas();if(primed)gas.state.confirmed=structuredClone(genesis);Object.assign(gas.state,remotePatch);
 const configPath=path.join(directory,'config.json'),listenPort=await freePort();
 let proc=null,logs='';
 const url='http://127.0.0.1:'+listenPort;
 const body={mode:'synthetic-local',generation,key,viewToken,endpoint:gas.url,directory,listenPort,bootstrap:snapshot,...configPatch,...configFactory?.(directory)};
 const http=(payload)=>localFetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}).then(r=>r.json());
 const api=(action,extra={})=>http({action,token:viewToken,...(body.mode==='synthetic-witnessed'?{generation}:{}),...extra});
 function launch({bootstrap=true,initialize=bootstrap,release=false}={}){
  const config={...body};if(!bootstrap)delete config.bootstrap;
  fs.writeFileSync(configPath,JSON.stringify(config),{mode:0o600});
  logs='';
  proc=spawn(process.execPath,[serverFile,configPath,...(initialize?['--initialize']:release?['--release']:[])],{
    env:{PATH:process.env.PATH,HOME:directory,WHITEBOARD_UNIFIED_TEST:'1',...envPatch},stdio:['ignore','pipe','pipe'],
  });
  proc.stdout.on('data',b=>logs+=b);proc.stderr.on('data',b=>logs+=b);
  return proc;
 }
 async function ready(){
  await eventually(async()=>{
   if(proc.exitCode!==null)assert.fail('adapter exited: '+logs);
   const r=await api('read_view');return r.ok;
  },'adapter startup '+logs);
 }
 async function stop(){
  if(proc&&proc.exitCode===null&&proc.signalCode===null){
   const exit=once(proc,'exit');proc.kill('SIGTERM');
   const killed=await Promise.race([exit.then(()=>true),sleep(3000).then(()=>false)]);
   if(!killed){proc.kill('SIGKILL');await exit;}
  }
  proc=null;
 }
 const f={directory,gas,url,api,http,launch,ready,stop,
  readDisk:()=>JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8')).data,
  logs:()=>logs};
 t.after(async()=>{await stop();if(!sharedGas)await gas.close();fs.rmSync(directory,{recursive:true,force:true});});
 return f;
}
async function sse(f,t,gen){
 const abort=new AbortController();
 t.after(()=>abort.abort());
 const response=await localFetch(f.url+'/events?t='+viewToken+(gen?'&g='+gen:''),{signal:abort.signal});
 assert.equal(response.status,200);
 const reader=response.body.getReader(),decoder=new TextDecoder(),events=[];
 let buffer='';
 void (async()=>{
  try{
   for(;;){
    const {done,value}=await reader.read();if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    let i;while((i=buffer.indexOf('\n\n'))>=0){
     const frame=buffer.slice(0,i);buffer=buffer.slice(i+2);
     const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');
     if(data)events.push({value:JSON.parse(data),disk:f.readDisk()});
    }
   }
  }catch(e){if(!abort.signal.aborted)events.push({error:e.message});}
 })();
 return {events,abort:()=>abort.abort()};
}
function checkError(r,error){assert.equal(r.ok,false);if(error)assert.equal(r.error,error);}
async function apply(f,head,op){
 const expected=model.apply(head,op);
 assert.equal(expected.ok,true,JSON.stringify(expected));
 const actual=await f.api('journal_apply',{op});
 assert.equal(actual.ok,true,JSON.stringify(actual));
 assert.deepEqual(actual.receipt,expected.receipt);assert.equal(actual.committedDigest,expected.envelope.digest);
 assert.equal(actual.digest,expected.envelope.digest);assert.equal(actual.seq,expected.envelope.state.seq);
 assert.equal(actual.latestId,latestId(expected.envelope));return expected.envelope;
}

test('adapter startup requires explicit synthetic config, init, remote authority and generation',async t=>{
 for(const cases of [
  {envPatch:{WHITEBOARD_UNIFIED_TEST:'0'}},
  {configPatch:{mode:'production'}},
  {configPatch:{key:viewToken}},
  {remotePatch:{readPatch:{authority:'gas'}}},
  {remotePatch:{readPatch:{generation:'b'.repeat(64)}}},
  {remotePatch:{readPatch:{mode:'production'}}},
  {remotePatch:{readPatch:{pendingCount:1}}},
  {remotePatch:{readPatch:{latestId:id(999)}}},
 ]){
  const f=await fixture(t,{primed:true,...cases}),proc=f.launch();
  const exited=once(proc,'exit');
  const code=await Promise.race([exited.then(([code])=>code),sleep(2500).then(()=>null)]);
  assert.notEqual(code,null,'unexpected startup: '+f.logs());assert.notEqual(code,0,f.logs());
  assert.equal(fs.existsSync(path.join(f.directory,'manifest.json')),false);
  assert.equal(f.gas.state.projects.length,0);
  await f.stop();
 }
 const f=await fixture(t),proc=f.launch({initialize:false});
 const [code]=await once(proc,'exit');assert.notEqual(code,0,f.logs());
 assert.equal(fs.existsSync(path.join(f.directory,'manifest.json')),false);
 assert.equal(f.gas.state.confirmed,null);
});

test('HTTP read and durable SSE publication precede async GAS projection; one ordered timeline, immutable IDs and CAS',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 const stream=await sse(f,t);
 const initial=await f.api('read_view');
 assert.equal(initial.unified,true);assert.equal(initial.latestId,null);assert.equal(initial.seq,0);
 checkError(await f.http({action:'read_view',token:'wrong'}));
 checkError(await f.http({action:'journal_apply',key,op:publish(genesis,1,'secret key is not a viewer')}));
 // Retired payloads cannot bypass the canonical op CAS, including old
 // restore/prepare paths. Named aliases are safe only with a complete op.
 for(const action of ['publish_view','write_view','insert_history','history_update','delete_history',
  'history_prepare_edit','prepare_history_delete','history_restore_info','history_restore_live']){
  checkError(await f.api(action,{board:board('legacy bypass'),id:id(1),postId:opId(1),submittedAt:Date.now()}),'canonical operation required');
 }
 assert.deepEqual(f.readDisk().head,genesis);
 assert.equal(f.gas.state.projects.length,0);
 const p=publish(genesis,1,'first');
 f.gas.state.hold=true;
 const committed=await apply(f,genesis,p);
 assert.equal(committed.state.records.length,1);
 assert.equal((await f.api('read_view')).latestId,id(1));
 assert.equal(f.readDisk().head.digest,committed.digest);
 assert.equal(f.readDisk().ackedSeq,0);
 await eventually(()=>f.gas.state.projects.length===1,'unblocked local commit and queued projection');
 assert.deepEqual(f.gas.state.confirmed,genesis);
 // A viewer must see the committed seq immediately even while GAS is held.
 const notification=await eventually(()=>stream.events.find(x=>x.value?.seq===1),'SSE for committed seq 1');
 assert.equal(notification.disk.head.digest,committed.digest);
 assert.equal(notification.disk.head.state.seq,1);
 stream.abort();
 const duplicate=await f.api('journal_apply',{op:p});assert.equal(duplicate.duplicate,true);
 checkError(await f.api('journal_apply',{op:{...p,board:board('changed duplicate')}}),'operation id conflict');
 checkError(await f.api('journal_apply',{op:publish(genesis,99,'stale')}),'snapshot conflict');
 checkError(await f.api('journal_apply',{op:{...publish(committed,99,'wrong generation'),generation:'b'.repeat(64)}}),'generation mismatch');
 const e2=await apply(f,committed,command(committed,'insert',id(2),2,{board:board('second')}));
 assert.equal((await f.api('read_view')).latestId,id(2));
 const changed=await apply(f,e2,command(e2,'edit',id(1),3,{expectedVersion:1,board:board('first edited')}));
 assert.equal(changed.state.records[0].id,id(1));assert.equal(changed.state.records[0].version,2);
 assert.equal((await f.api('read_view')).latestId,id(2));
 const listed=await f.api('history_list');
 assert.deepEqual(listed.entries.map(r=>r.id),[id(2),id(1)]);
 assert.deepEqual(listed.orderedIds,[id(1),id(2)]);
 const first=await f.api('history_get',{id:id(1)});
 assert.equal(first.ok,true);assert.equal(first.entry.board.objects[0].text,'first edited');
 checkError(await f.api('journal_apply',{op:command(changed,'delete',id(1),4,{expectedVersion:1})}),'record conflict');
 const prior=f.readDisk();
 assert.equal((await f.api('show_history',{id:id(1)})).ok,true);
 assert.deepEqual(f.readDisk(),prior,'transient display command must not persist a different latest');
 assert.equal((await f.api('read_view')).latestId,id(2));
 const deleted=await apply(f,changed,command(changed,'delete',id(2),5,{expectedVersion:1}));
 assert.equal((await f.api('read_view')).latestId,id(1));
 checkError(await f.api('history_get',{id:id(2)}),'not found');
 const empty=await apply(f,deleted,command(deleted,'delete',id(1),6,{expectedVersion:2}));
 assert.equal((await f.api('read_view')).latestId,null);
 assert.equal(empty.state.records.length,0);
 checkError(await f.api('journal_apply',{op:command(empty,'publish',id(2),9,{board:board('resurrection'),evictId:null})}),'id unavailable');
 const tombstones=await f.api('history_list',{knownIds:[id(1),id(2)]});
 assert.deepEqual(tombstones.deletedIds,[id(1),id(2)]);
 assert.deepEqual(tombstones.orderedIds,[]);
 assert.equal(f.readDisk().journal.length,5);
 assert.equal(f.readDisk().ackedSeq,0);
 f.gas.release();
 await eventually(()=>f.readDisk().ackedSeq===5,'all five independent projections');
 assert.deepEqual(f.gas.state.confirmed,empty);
 assert.deepEqual(f.gas.state.projects.map(x=>x.op.opId),[opId(1),opId(2),opId(3),opId(5),opId(6)]);
 assert.ok(f.gas.state.requests.every(req=>req.key===key&&req.generation===generation&&req.token===undefined));
});

// Raw 04A1 Faceboard idle fixture from public/initial-boards.js at
// 11b3f64093b703bec6df4a1b805517ca8feabf75. Digest independently measured
// using board-json@1.0.1's public package validator.
const idleV2=JSON.parse(fs.readFileSync(new URL('./fixtures/whiteboard-idle-board-v2.json',import.meta.url),'utf8'));
const idleDigest='aeeb05072d863f6663a522b940a871b7a87045a3d24e8e61fdde631933ccacdc';
const digestBoard=b=>createHash('sha256').update(JSON.stringify(b)).digest('hex');

test('v1 byte digest including historical lenient image input stays unchanged',()=>{
 const v1={demo:true,schema:1,ignored:'extra',objects:[
  {type:'image',id:'img',x:10,y:2,w:3,h:4,src:'data:image/png;base64,A',text:'古い\r\n図',ignored:true},
  {id:'rect',type:'rect',x:0,y:0,w:1200,h:675,animation:{bad:true}}
 ],orientation:'portrait'};
 const canonical=normalize(v1);
 assert.equal(digestBoard(canonical),'74b6d6faf3e19aafb5accdad33146d40198c9e0ba2c4ff61b4a85af00e4bd49f');
 assert.deepEqual(normalize(canonical),canonical);
 assert.throws(()=>normalize({...v1,schema:2})); // strict v2 image rule
});

test('v2 canonical hash, animation defaults, shapes and invalid payloads match package rules',()=>{
 const canonical=normalize(idleV2);
 assert.equal(canonical.objects.length,15);
 assert.equal(digestBoard(canonical),idleDigest);
 assert.equal(JSON.stringify(normalize(canonical)),JSON.stringify(canonical));
 assert.ok(canonical.objects.some(o=>o.type==='ellipse'));
 const base={id:'shape',type:'polygon',x:0,y:0,w:30,h:40,points:[[0,0],[1,0],[1,1]]};
 const animation={durationMs:100, keyframes:[{t:0},{t:100,opacity:0}]};
 const make=o=>({schema:2,demo:true,objects:[o]});
 const polygon=normalize(make({...base,animation})).objects[0];
 assert.deepEqual(polygon.points,base.points);
 assert.deepEqual(polygon.animation,{durationMs:100,iterations:1,keyframes:[
  {t:0,translateX:0,translateY:0,scaleX:1,scaleY:1,rotation:0,opacity:1},
  {t:100,translateX:0,translateY:0,scaleX:1,scaleY:1,rotation:0,opacity:0}
 ]});
 for(const invalid of [
  {...idleV2,schema:3},{...idleV2,orientation:'square'},
  {...idleV2,objects:[...idleV2.objects,idleV2.objects[0]]},
  make({...base,points:[[0,0],[1,1],[0,1],[1,0]]}),
  make({...base,animation:{...animation,unknown:true}}),
  make({...base,animation:{...animation,keyframes:[{t:0},{t:100,opacity:2}]}}),
  make({...base,animation:{...animation,keyframes:[{t:0},{t:100,src:'data:image/png;base64,AAAA'}]}}),
  make({...base,type:'image',src:'https://example.invalid/image.png'}),
  make({...base,type:'image',src:'data:image/png;base64,A'}),
 ]) assert.throws(()=>normalize(invalid));
 const source='data:image/png;base64,'+'A'.repeat(119960);
 const image={id:'img',type:'image',x:0,y:0,w:20,h:20,src:source};
 assert.throws(()=>normalize({schema:2,demo:true,objects:Array.from({length:17},(_,i)=>({...image,id:'img-'+i}))}),/capacity/);
});

test('v2 idle board publishes through authenticated CAS, projects exact digest and survives restart',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 const p=command(genesis,'publish',id(1),1,{board:idleV2,evictId:null});
 checkError(await f.http({action:'journal_apply',token:'wrong',op:p}));
 assert.deepEqual(f.readDisk().head,genesis);
 checkError(await f.api('journal_apply',{op:{...p,board:{...idleV2,schema:3}}}),'invalid board');
 assert.deepEqual(f.readDisk().head,genesis);
 const head=await apply(f,genesis,p);
 const stored=head.state.records[0];
 assert.equal(stored.contentId,idleDigest);
 assert.equal(digestBoard((await f.api('history_get',{id:id(1)})).entry.board),idleDigest);
 assert.equal(digestBoard((await f.api('read_view')).board),idleDigest);
 const stale=command(genesis,'insert',id(2),2,{board:idleV2});
 checkError(await f.api('journal_apply',{op:stale}),'snapshot conflict');
 assert.equal((await f.api('journal_apply',{op:p})).duplicate,true);
 await eventually(()=>f.readDisk().ackedSeq===1,'v2 confirmed projection');
 assert.deepEqual(f.gas.state.confirmed,head);
 assert.equal(f.gas.state.projects.length,1);
 await f.stop();f.launch({bootstrap:false});await f.ready();
 assert.deepEqual(f.readDisk().head,head);
 assert.equal(digestBoard((await f.api('read_view')).board),idleDigest);
});

test('queued commits survive a process restart, exact duplicates converge, conflicting acknowledgement retains FIFO',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 f.gas.state.badAck=true;
 const first=await apply(f,genesis,publish(genesis,1,'first'));
 const second=await apply(f,first,publish(first,2,'second'));
 await eventually(()=>f.gas.state.confirmed.state.seq===1,'remote first projection even though ACK invalid');
 assert.equal(f.readDisk().ackedSeq,0);assert.equal(f.readDisk().head.digest,second.digest);
 assert.ok(f.gas.state.projects.every(p=>p.op.opId===opId(1)));
 await f.stop();f.gas.state.badAck=false;
 f.launch({bootstrap:false});await f.ready();
 assert.equal((await f.api('read_view')).latestId,id(2));
 await eventually(()=>f.readDisk().ackedSeq===2,'restart acknowledges exact first and second');
 assert.deepEqual(f.gas.state.confirmed,second);
 const ids=f.gas.state.projects.map(p=>p.op.opId);
 assert.ok(ids.filter(x=>x===opId(1)).length>=2,'first projection retry required');
 assert.equal(ids.at(-1),opId(2));assert.ok(ids.slice(0,-1).every(x=>x===opId(1)));
});

test('speculative GAS FIFO is reconciled in exact order when compatible',async t=>{
 const f=await fixture(t);f.launch();await f.ready();await f.stop();
 const first=publish(genesis,7,'fallback first'),head=result(model.apply(genesis,first));
 const second=command(head,'insert',id(8),8,{board:board('fallback second')});
 f.gas.state.pending=[first,second];f.gas.state.revision=2;
 f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.gas.state.pending.length===0&&f.readDisk().ackedSeq===2,'fallback FIFO replay');
 assert.deepEqual(f.gas.state.projects.map(p=>p.op.opId),[opId(7),opId(8)]);
 assert.equal((await f.api('read_view')).latestId,id(8));
 assert.deepEqual(f.gas.state.confirmed,result(model.apply(head,second)));
});

test('speculative GAS FIFO conflicts stay queued rather than being silently overwritten',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 f.gas.state.hold=true;
 const local=publish(genesis,1,'a local commit'),head=await apply(f,genesis,local);
 await eventually(()=>f.gas.state.projects.length===1,'local projection held');
 const pending=publish(genesis,7,'fallback queued while distribution was unavailable');
 // GAS accepted the fallback against its own still-confirmed genesis.
 assert.equal(model.apply(f.gas.state.confirmed,pending).ok,true);
 f.gas.state.pending=[pending];f.gas.state.revision++;
 f.gas.release();
 await eventually(()=>f.gas.state.confirmed.state.seq===1&&f.readDisk().ackedSeq===1,'first exact projection');
 const status=await eventually(async()=>{
  const r=await f.api('read_view');
  return r.blocked==='pending conflict'?r:false;
 },'adapter observes speculative conflict');
 assert.equal(status.latestId,id(1));
 assert.equal(status.blocked,'pending conflict');
 checkError(await f.api('journal_apply',{op:publish(head,8,'new unrelated distributor write')}));
 assert.deepEqual(f.gas.state.pending,[pending]);
 assert.deepEqual(f.gas.state.confirmed,head);
 assert.equal(f.gas.state.projects.length,1);
 await f.stop();const proc=f.launch({bootstrap:false});
 const outcome=await eventually(async()=>{
  if(proc.exitCode!==null)return 'refused';
  try{const r=await f.api('read_view');return r.ok?'read-only':false;}catch{return false;}
 },'blocked FIFO persists across restart');
 if(outcome==='read-only')checkError(await f.api('journal_apply',{op:publish(head,9,'unrelated post after restart')}));
 else assert.notEqual(proc.exitCode,0);
 assert.deepEqual(f.gas.state.pending,[pending]);
 assert.deepEqual(f.gas.state.confirmed,head);
 assert.equal(f.gas.state.projects.length,1);
});

test('restart refuses a remote projection rollback behind durable acknowledged sequence',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 const committed=await apply(f,genesis,publish(genesis,1,'locally committed'));
 await eventually(()=>f.readDisk().ackedSeq===1,'first complete projection');
 const before=f.readDisk();assert.equal(before.head.digest,committed.digest);
 await f.stop();f.gas.state.confirmed=structuredClone(genesis);f.gas.state.revision++;
 const proc=f.launch({bootstrap:false}),[code]=await once(proc,'exit');
 assert.notEqual(code,0,f.logs());assert.deepEqual(f.readDisk(),before);
 assert.equal(f.gas.state.projects.length,1);
});

test('full ordered timeline requires exact oldest-ID publish eviction and never evicts on insert or edit',async t=>{
 const records=Array.from({length:20},(_,i)=>{
  const b=normalize(board('fixture '+(i+1)));
  return {id:id(i+1),contentId:createHash('sha256').update(JSON.stringify(b)).digest('hex'),version:1,order:i+1,inserted:false,board:b};
 });
 const bootstrap={...snapshot,records},initial=result(model.initialize(bootstrap));
 const f=await fixture(t,{configPatch:{bootstrap}});f.launch();await f.ready();
 assert.equal((await f.api('read_view')).latestId,id(20));
 checkError(await f.api('journal_apply',{op:command(initial,'insert',id(21),21,{board:board('must not evict')})}),'history capacity');
 checkError(await f.api('journal_apply',{op:command(initial,'publish',id(21),21,{board:board('wrong eviction'),evictId:id(2)})}),'history capacity');
 const changed=await apply(f,initial,command(initial,'edit',id(1),22,{expectedVersion:1,board:board('edit oldest, retain order')}));
 assert.equal(changed.state.records.length,20);assert.equal(changed.state.tombstones.length,0);
 assert.deepEqual((await f.api('history_list')).orderedIds,records.map(r=>r.id));
 const next=await apply(f,changed,command(changed,'publish',id(21),23,{board:board('correct eviction'),evictId:id(1)}));
 assert.equal(next.state.records.length,20);assert.equal(next.state.tombstones.length,1);
 assert.equal(next.state.tombstones[0].id,id(1));checkError(await f.api('history_get',{id:id(1)}),'not found');
 const l=await f.api('history_list',{knownIds:[id(1),id(2)]});
 assert.deepEqual(l.orderedIds,[...records.slice(1).map(r=>r.id),id(21)]);
 assert.deepEqual(l.deletedIds,[id(1)]);
 await eventually(()=>f.readDisk().ackedSeq===2,'two exact projections');
 assert.deepEqual(f.gas.state.confirmed,next);
});

test('exclusive generation claim rejects separate owner and survives normal stop/restart',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 const firstOwner=f.gas.state.claimedOwner,ownerFile=path.join(f.directory,'owner.json'),saved=fs.readFileSync(ownerFile,'utf8');
 assert.match(firstOwner,/^[0-9a-f-]{36}$/);assert.equal(fs.statSync(ownerFile).mode&0o077,0);
 const other=await fixture(t,{sharedGas:f.gas});
 const denied=other.launch(),[code]=await once(denied,'exit');
 assert.notEqual(code,0,other.logs());assert.equal(fs.existsSync(path.join(other.directory,'manifest.json')),false);
 assert.equal(f.gas.state.claimedOwner,firstOwner);
 const otherOwner=JSON.parse(fs.readFileSync(path.join(other.directory,'owner.json'),'utf8')).owner;
 assert.notEqual(otherOwner,firstOwner);
 assert.ok(f.gas.state.requests.some(r=>['journal_read','journal_claim'].includes(r.action)&&r.owner===otherOwner));
 await f.stop();assert.equal(f.gas.state.claimedOwner,firstOwner);
 f.launch({bootstrap:false});await f.ready();
 assert.equal(fs.readFileSync(ownerFile,'utf8'),saved);
 assert.equal(f.gas.state.claimedOwner,firstOwner);
 const committed=await apply(f,genesis,publish(genesis,1,'same owner resumed'));
 await eventually(()=>f.readDisk().ackedSeq===1,'same owner projected');
 assert.deepEqual(f.gas.state.confirmed,committed);
 assert.ok(f.gas.state.projects.every(p=>p.owner===firstOwner));
});
test('explicit release fails without exact settled head and succeeds only after all local and remote FIFO work',async t=>{
 const f=await fixture(t);f.launch();await f.ready();
 const owner=f.gas.state.claimedOwner;
 f.gas.state.refuseProjection=true;
 const head=await apply(f,genesis,publish(genesis,1,'pending local operation'));
 await eventually(()=>f.gas.state.projects.length>0,'unsettled projection attempted');
 await f.stop();
 const refused=f.launch({bootstrap:false,release:true}),[bad]=await once(refused,'exit');
 assert.notEqual(bad,0,f.logs());assert.equal(f.gas.state.claimedOwner,owner);
 assert.equal(f.readDisk().ackedSeq,0);assert.deepEqual(f.readDisk().head,head);
 f.gas.state.refuseProjection=false;
 f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.readDisk().ackedSeq===1,'durable acknowledgement');
 await f.stop();
 const exactManifest=f.readDisk(),remotePending=publish(head,2,'remote fallback remains queued');
 f.gas.state.pending=[remotePending];
 const pendingRefused=f.launch({bootstrap:false,release:true}),[pendingBad]=await once(pendingRefused,'exit');
 assert.notEqual(pendingBad,0,f.logs());assert.equal(f.gas.state.claimedOwner,owner);assert.deepEqual(f.readDisk(),exactManifest);
 f.launch({bootstrap:false});await f.ready();await eventually(()=>f.readDisk().ackedSeq===2&&f.gas.state.pending.length===0,'fallback settled');
 await f.stop();
 f.gas.state.loseReleaseResponse=true;
 const ambiguous=f.launch({bootstrap:false,release:true}),[ambiguousCode]=await once(ambiguous,'exit');
 assert.notEqual(ambiguousCode,0,f.logs());assert.equal(f.gas.state.claimedOwner,null);
 const manifestAfterRelease=f.readDisk();
 const release=f.launch({bootstrap:false,release:true}),[released]=await once(release,'exit');
 assert.equal(released,0,f.logs());assert.equal(f.gas.state.claimedOwner,null);assert.deepEqual(f.readDisk(),manifestAfterRelease);
 assert.equal(f.readDisk().ackedSeq,2);
 const request=f.gas.state.requests.filter(r=>r.action==='journal_release').at(-1);
 assert.equal(request.owner,owner);assert.equal(request.expectedSeq,2);assert.equal(request.expectedDigest,f.readDisk().head.digest);
 const restart=f.launch({bootstrap:false}),[restartCode]=await once(restart,'exit');
 assert.notEqual(restartCode,0,f.logs());assert.equal(f.gas.state.claimedOwner,null);
 assert.equal(f.gas.state.requests.filter(r=>r.action==='journal_claim').length,1);
 assert.equal(f.readDisk().ackedSeq,2);
});

test('isolated stage remote timeout is explicitly bounded; default and one safe redirect deadline are preserved',async t=>{
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-unified-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const configPath=path.join(directory,'config.json');
 const source=fs.readFileSync(serverFile,'utf8'),begin=source.indexOf('const fail='),end=source.indexOf('function ownerFor');
 assert.ok(begin>=0&&end>begin);
 const signals=[],requests=[];
 const fakeSignal={timeout:ms=>{const signal={ms};signals.push(signal);return signal;}};
 const fakeFetch=async(url,options)=>{
  requests.push({url,options});
  if(requests.length%2===1)return {status:302,headers:{get:()=> 'https://script.googleusercontent.com/synthetic-result'}};
  return {status:200,ok:true,json:async()=>({ok:true})};
 };
 const {loadConfig,createRemote}=vm.runInNewContext(source.slice(begin,end)+'\n({loadConfig,createRemote})',{fs,path,process:{getuid:()=>process.getuid(),env:{WHITEBOARD_UNIFIED_TEST:'1'}},URL,createJournalModel,normalize:daemonNormalize,AbortSignal:fakeSignal,fetch:fakeFetch});
 const stage={mode:'staging-isolated',generation,key,viewToken,endpoint:'https://script.google.com/macros/s/synthetic-stage/exec',directory,listenPort:40001,bootstrap:snapshot};
 const read=config=>{fs.writeFileSync(configPath,JSON.stringify(config),{mode:0o600});return loadConfig(configPath);};
 for(const value of [14999,90001,15000.5,'90000',null,0])assert.throws(()=>read({...stage,remoteTimeoutMs:value}),/invalid staging remote timeout/);
 const local={...stage,mode:'synthetic-local',endpoint:'http://127.0.0.1:40002'};
 assert.throws(()=>read({...local,remoteTimeoutMs:90000}),/invalid staging remote timeout/);
 assert.throws(()=>read({...stage,mode:'production',remoteTimeoutMs:90000}),/staging fence required/);
 // Diagnostic or forged proof input must never open production mode.
 assert.throws(()=>read({...stage,mode:'production',cutoverProof:{activationAllowed:true,syntheticProofConsistent:true}}),/invalid unified configuration/);
 assert.equal(requests.length,0);
 assert.equal(read(local).remoteTimeoutMs,undefined);
 for(const [config,expected] of [[stage,15000],[{...stage,remoteTimeoutMs:15000},15000],[{...stage,remoteTimeoutMs:90000},90000]]){
  const c=read(config);await createRemote(c)('journal_read');
  const signal=signals.at(-1),[post,get]=requests.slice(-2);
  assert.equal(signal.ms,expected);
  assert.equal(post.options.signal,signal);assert.equal(get.options.signal,signal);
  assert.equal(post.options.redirect,'manual');assert.equal(get.options.redirect,'error');
  assert.equal(typeof post.options.body,'string');assert.equal(get.options.body,undefined);
 }
});

test('opt-in transport capability requires exact generation for RPC/SSE and tags shared display acknowledgement',async t=>{
 const scope='c'.repeat(64),f=await fixture(t,{configPatch:{transportScope:scope}});f.launch();await eventually(async()=>{try{return (await f.http({action:'transport_mode',token:viewToken})).ok;}catch{return false;}},'capability ready');
 assert.deepEqual(await f.http({action:'transport_mode',token:viewToken}),{ok:true,mode:'unified',generation,scope});
 checkError(await f.http({action:'transport_mode',token:'wrong'}),'forbidden');
 checkError(await f.http({action:'journal_read_view',token:viewToken}),'generation mismatch');
 checkError(await f.http({action:'journal_read_view',token:viewToken,generation:'b'.repeat(64)}),'generation mismatch');
 assert.equal((await localFetch(f.url+'/events?t='+viewToken)).status,409);
 const stream=await sse(f,t,generation);
 const applyOp=async op=>f.http({action:'journal_apply',token:viewToken,generation,op});
 const first=await applyOp(publish(genesis,1,'first'));assert.equal(first.ok,true);
 const one=model.apply(genesis,publish(genesis,1,'first')).envelope;
 const second=await applyOp(publish(one,2,'second'));assert.equal(second.ok,true);
 const ack=await f.http({action:'show_history',token:viewToken,generation,id:id(1)});assert.equal(ack.ok,true);assert.equal(ack.generation,generation);
 await eventually(()=>stream.events.some(e=>e.value?.action==='show_history'&&e.value.generation===generation),'tagged display event');
 const selected=await f.http({action:'journal_read_view',token:viewToken,generation,displayAfter:ack.cursor-1});assert.equal(selected.display.id,id(1));assert.equal(selected.display.generation,generation);
 const fresh=await f.http({action:'journal_read_view',token:viewToken,generation});assert.equal(fresh.latestId,id(2));assert.equal(Object.hasOwn(fresh,'display'),false);
 assert.equal((await f.http({action:'history_get',token:viewToken,generation,id:id(1)})).generation,generation);
});
test('actual witnessed daemon holds HTTP/read/SSE/GAS until independent CAS, recovers exact lost ACK',async t=>{
 const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),kid=witnessKeyId(jwk),token='synthetic-daemon-witness-token-0123456789',owner=opId(88),scope=id(90);
 let high={seq:0,digest:genesis.digest},accepted=null,hold=true,release=null,entered=false,loseAfter=false,offline=false,expectedIdentity;
 const acceptedOps=[],eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 const signer=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const {action,nonce,issuedAt,...expected}=JSON.parse(raw);
  const reject=()=>res.writeHead(409).end('{}');
  if(offline||req.headers.authorization!=='Bearer '+token||!expectedIdentity||!Object.keys(expectedIdentity).every(k=>expected[k]===expectedIdentity[k]))return reject();
  let purpose;
  if(action==='attest_checkpoint'){
   purpose='checkpoint-read';if(!eq(expected.checkpoint,high))return reject();
  }else if(action==='attest_commit'){
   purpose='commit';
   if(!eq(expected.checkpoint,high)){
    if(!eq(expected.previous,high)||expected.checkpoint.seq!==high.seq+1)return reject();
    accepted=structuredClone(expected);high=structuredClone(expected.checkpoint);acceptedOps.push(expected.opId);
   }else if(!eq(accepted,expected))return reject();
   if(hold){entered=true;await new Promise(r=>release=r);}
   if(loseAfter){loseAfter=false;offline=true;return res.destroy();}
  }else return reject();
  const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const message=b64({alg:'RS256',typ:'whiteboard-witness+jws',kid})+'.'+b64({version:1,purpose,audience:'whiteboard-production',nonce,iat:issuedAt,exp:issuedAt+30000,...expected});
  const attestation=message+'.'+sign('sha256',Buffer.from(message),kp.privateKey).toString('base64url');
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({ok:true,attestation}));
 });
 const witnessPort=await listen(signer);t.after(async()=>{release?.();signer.closeAllConnections();await new Promise(r=>signer.close(r));});
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-witness-',envPatch:{WHITEBOARD_UNIFIED_WITNESS_TEST:'1'},configFactory:directory=>({mode:'synthetic-witnessed',transportScope:scope,witnessGenesis:genesis.digest,witnessIdentity:(expectedIdentity={scope,generation,owner,hostDigest:id(91),writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,directory),proofDigest:id(92)}),witness:{mode:'synthetic-witness',endpoint:'http://127.0.0.1:'+witnessPort,jwk,keyId:kid,clientToken:token}})});
 f.launch();await f.ready();const events=await sse(f,t,generation);
 await eventually(()=>events.events.length===1,'initial SSE');
 const p=publish(genesis,1,'witnessed'),e=result(model.apply(genesis,p));
 let returned=false;const request=f.api('journal_apply',{op:p}).then(r=>{returned=true;return r;});
 await eventually(()=>entered,'held independent signature');assert.equal(f.readDisk().head.digest,e.digest);assert.equal(returned,false);
 assert.equal(f.gas.state.projects.length,0);assert.equal(events.events.length,1);
 assert.equal((await f.api('read_view')).ok,false);assert.equal((await f.api('history_get',{id:p.id})).ok,false);
 assert.equal((await f.api('transport_mode')).mode,'frozen');
 assert.equal((await localFetch(f.url+'/?t='+viewToken+'&g='+generation)).status,503);
 assert.equal((await localFetch(f.url+'/events?t='+viewToken+'&g='+generation)).status,503);
 hold=false;release();assert.equal((await request).ok,true);
 await eventually(()=>events.events.some(x=>x.value?.action==='journal_committed'),'witnessed SSE');
 await eventually(()=>f.gas.state.confirmed.digest===e.digest,'GAS projection after witness');
 await eventually(async()=> (await f.api('read_view')).ok,'ready after projection');
 assert.equal((await f.api('read_view')).digest,e.digest);
 loseAfter=true;const p2=publish(e,2,'lost ACK'),e2=result(model.apply(e,p2));
 const rejected=await f.api('journal_apply',{op:p2});assert.equal(rejected.ok,false);
 assert.equal(f.readDisk().head.digest,e2.digest);assert.equal(f.gas.state.confirmed.digest,e.digest);
 assert.equal((await f.api('read_view')).ok,false);
 assert.equal(events.events.filter(x=>x.value?.action==='journal_committed').length,1);
 await f.stop();offline=false;f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.gas.state.confirmed.digest===e2.digest,'recovered exact projection');
 await eventually(async()=> (await f.api('read_view')).ok,'ready after recovery');
 assert.deepEqual(acceptedOps,[p.opId,p2.opId]);assert.equal((await f.api('journal_apply',{op:p2})).duplicate,true);
 assert.equal((await f.api('read_view')).digest,e2.digest);
 // A speculative GAS fallback cannot become confirmed or visible without
 // the same witness facade. The timer eventually recovers it.
 const p3=publish(e2,3,'fallback'),e3=result(model.apply(e2,p3));hold=true;entered=false;
 f.gas.state.pending.push(p3);
 await eventually(()=>entered,'held fallback witness',8500);
 assert.equal(f.gas.state.confirmed.digest,e2.digest);assert.equal(f.readDisk().head.digest,e3.digest);
 assert.equal((await f.api('read_view')).ok,false);
 hold=false;release();
 await eventually(()=>f.gas.state.confirmed.digest===e3.digest,'fallback projection after witness');
 assert.deepEqual(acceptedOps,[p.opId,p2.opId,p3.opId]);
});
test('ordinary staging mode cannot enter a witnessed fixture directory',async t=>{
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-witness-'});
 const proc=f.launch();await once(proc,'exit');assert.notEqual(proc.exitCode,0);
 assert.match(f.logs(),/whiteboard unified staging startup refused/);
 assert.equal(f.gas.state.requests.length,0);
});

test('production target config is explicit, pins HTTPS deployment and directory, and never sends secrets in redirect GET',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'whiteboard-proof-only-')),directory=path.join(root,'whiteboard-unified-production-fixture');fs.mkdirSync(directory,{mode:0o700});
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const configPath=path.join(directory,'config.json');
 const {validCutoverProofConfig}=await import('../prototype/whiteboard/cutover-rehearsal-admission.mjs');
 const {validTransportScope}=await import('../.bin/whiteboard-transport-contract.mjs');
 const env={},requests=[],fakeSignal={timeout:ms=>({ms})};
 const fakeFetch=async(url,options)=>{requests.push({url,options});return requests.length===1?{status:303,headers:{get:()=> 'https://script.googleusercontent.com/fixture'}}:{status:200,ok:true,json:async()=>({ok:true})};};
 const source=fs.readFileSync(serverFile,'utf8'),begin=source.indexOf('const fail='),end=source.indexOf('function ownerFor');
 const {loadConfig,createRemote}=vm.runInNewContext(source.slice(begin,end)+'\n({loadConfig,createRemote})',{fs,path,os,process:{getuid:()=>process.getuid(),env},URL,createJournalModel,normalize:daemonNormalize,AbortSignal:fakeSignal,fetch:fakeFetch,validCutoverProofConfig,validTransportScope,cutoverDirectoryDigest});
 const scope=id(888),owner='00000000-0000-4000-8000-000000000001',scriptId='synthetic-stage',deploymentId='synthetic-deployment';
 const proof={policy:'two-system-async',scope,scriptId,deploymentId,expectedOwner:owner,proofDigest:id(12),legacyCaptureDigest:id(13),genesisDigest:genesis.digest,legacyRevisionBase:1000,writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,directory)};
 const config={mode:'production-two-system',generation,key,viewToken,endpoint:'https://script.google.com/macros/s/'+deploymentId+'/exec',directory,listenPort:40001,transportScope:scope,cutoverProof:proof,remoteTimeoutMs:90000};
 const read=c=>{fs.writeFileSync(configPath,JSON.stringify(c),{mode:0o600});return loadConfig(configPath);};
 assert.throws(()=>read(config),/staging fence required/);env.WHITEBOARD_UNIFIED_TWO_SYSTEM_PRODUCTION='1';
 env.WHITEBOARD_UNIFIED_TEST='1';assert.throws(()=>read(config),/staging fence required/);delete env.WHITEBOARD_UNIFIED_TEST;
 for(const bad of [{...config,endpoint:'https://script.google.com/macros/s/other-deployment/exec'},{...config,endpoint:config.endpoint+'?x=1'},{...config,transportScope:id(55)},{...config,cutoverProof:{...proof,writerDirectoryDigest:id(8)}}])assert.throws(()=>read(bad));
 assert.equal(requests.length,0);const c=read(config);assert.equal(c.mode,'production-two-system');
 await createRemote(c)('journal_read');assert.equal(requests.length,2);assert.equal(requests[0].options.signal.ms,90000);assert.equal(requests[1].options.signal,requests[0].options.signal);assert.equal(requests[1].options.body,undefined);
});
