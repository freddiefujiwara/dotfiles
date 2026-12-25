import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createJournalModel} from '../prototype/whiteboard/unified-journal.mjs';
import {witnessKeyId} from '../prototype/whiteboard/production-witness.mjs';
import {openWitnessedWriter} from '../prototype/whiteboard/witnessed-writer.mjs';
const id=n=>n.toString(16).padStart(64,'0'),uuid=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const generation=id(1),identity={scope:id(2),generation,owner:uuid(1),hostDigest:id(3),writerDirectoryDigest:id(4),proofDigest:id(5)};
const model=createJournalModel(b=>b);
const initial=model.initialize({complete:true,generation,records:[],tombstones:[]}).envelope;
const cp=e=>({seq:e.state.seq,digest:e.digest}),genesis=initial.digest;
const op=(head,n)=>({generation,opId:uuid(n),expectedSeq:head.state.seq,expectedDigest:head.digest,type:'publish',id:id(n),board:{schema:1,objects:[{id:'text',type:'text',x:1,y:1,w:10,h:10,text:'synthetic'+n}]},evictId:null});
const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),keyId=witnessKeyId(jwk),token='synthetic-commit-witness-private-token';
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const signature=p=>{const s=b64({alg:'RS256',typ:'whiteboard-witness+jws',kid:keyId})+'.'+b64(p);return s+'.'+sign('sha256',Buffer.from(s),kp.privateKey).toString('base64url');};
const unavailable={ok:false,error:'witness boundary unavailable'};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function fixture(t){
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-writer-')),opens=[],events=[],accepts=[],listeners=new Set();
 let high=cp(initial),accepted=null,behavior='normal',entered=null,release=null;
 const server=createServer(async(req,res)=>{
  let raw='';for await(const p of req)raw+=p;
  const b=JSON.parse(raw),{action,nonce,issuedAt,...expected}=b;
  const refuse=()=>res.writeHead(409).end('{}');
  if(req.headers.authorization!=='Bearer '+token||!Object.keys(identity).every(k=>b[k]===identity[k]))return refuse();
  if(behavior==='offline')return res.writeHead(503).end('{}');
  let purpose;
  if(action==='attest_checkpoint'){
   purpose='checkpoint-read';
   if(!equal(b.checkpoint,high))return refuse();
  }else if(action==='attest_commit'){
   purpose='commit';
   if(!equal(b.checkpoint,high)){
    if(!equal(b.previous,high)||b.checkpoint.seq!==high.seq+1)return refuse();
    if(behavior==='lose-before')return res.destroy();
    accepted=structuredClone(expected);high=structuredClone(b.checkpoint);accepts.push(b.opId);
   }else if(!equal(accepted,expected))return refuse();
   if(behavior==='hold'){entered?.();await new Promise(r=>release=r);}
   if(behavior==='lose-after')return res.destroy();
  }else return refuse();
  const p={version:1,purpose,audience:'whiteboard-production',nonce,iat:issuedAt,exp:issuedAt+30000,...expected};
  if(behavior==='bad-signature')p.nonce=id(99);
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({ok:true,attestation:signature(p)}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const witness={endpoint:'http://127.0.0.1:'+server.address().port,jwk,keyId,clientToken:token,mode:'synthetic-witness'};
 async function open(extra={}){const w=await openWitnessedWriter({directory,initial,model,genesis,identity,witness,mode:'synthetic-commit-witness',notify:r=>{events.push(r);for(const fn of listeners)fn(r);},...extra});opens.push(w);return w;}
 t.after(async()=>{release?.();for(const w of opens.reverse())w.close();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(directory,{recursive:true,force:true});});
 return {directory,events,accepts,listeners,open,behavior:b=>behavior=b,high:()=>high,setHigh:h=>high=h,hold:()=>{behavior='hold';return new Promise(r=>entered=r);},release:()=>release(),manifest:()=>JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8'))};
}
test('durable commit before signed external CAS; HTTP/read/SSE/outbox unavailable until verified',async t=>{
 const f=await fixture(t),w=await f.open(),entered=f.hold();
 assert.equal(w.status().head.digest,genesis);
 const p=op(initial,2),app=createServer(async(req,res)=>{
  if(req.url==='/events'){
   res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});res.flushHeaders();
   const notify=r=>res.write('data: '+JSON.stringify(r.receipt)+'\n\n');
   f.listeners.add(notify);res.on('close',()=>f.listeners.delete(notify));return;
  }
  const result=req.method==='POST'?await w.apply(p):w.status();
  res.writeHead(result.ok?200:503,{'Content-Type':'application/json'}).end(JSON.stringify(result));
 });
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>{app.closeAllConnections();return new Promise(r=>app.close(r));});
 const url='http://127.0.0.1:'+app.address().port;
 const sse=await fetch(url+'/events'),reader=sse.body.getReader();
 let gotSse=false;const event=reader.read().then(x=>{gotSse=true;return new TextDecoder().decode(x.value);});
 let returned=false;const write=fetch(url,{method:'POST'}).then(async r=>{returned=true;return {status:r.status,body:await r.json()};});
 await entered;
 assert.equal(f.manifest().data.head.state.seq,1);assert.equal(f.high().seq,1);
 assert.equal(returned,false);assert.equal(gotSse,false);assert.equal(f.events.length,0);
 assert.equal((await fetch(url)).status,503);
 assert.deepEqual(await w.apply(p),unavailable);assert.equal(w.committed(p.opId),null);
 assert.deepEqual(await w.flushOne(()=>assert.fail('unconfirmed outbox escaped')),unavailable);
 assert.deepEqual(await w.reconcile(),{ok:false,error:'writer unavailable'});
 assert.throws(()=>w.close(),/in flight/);
 f.release();const r=await write;assert.equal(r.status,200);assert.equal(r.body.ok,true);
 assert.match(await event,/data: /);await reader.cancel();assert.equal(f.events.length,1);assert.equal((await (await fetch(url)).json()).head.state.seq,1);
 assert.equal((await w.apply(p)).duplicate,true);assert.deepEqual(f.accepts,[p.opId]);assert.equal(w.committed(p.opId).op.opId,p.opId);assert.equal(w.committed(uuid(100)),null);
 assert.equal((await w.flushOne(row=>({generation,receipt:row.receipt,digest:row.digest}))).ackedSeq,1);
});
for(const behavior of ['lose-before','lose-after'])test('restart reconciles exact withheld op after '+behavior,async t=>{
 const f=await fixture(t),w=await f.open(),p=op(initial,2);
 f.behavior(behavior);assert.deepEqual(await w.apply(p),{ok:false,error:'commit witness unconfirmed'});
 assert.deepEqual(w.status(),unavailable);assert.deepEqual(await w.apply(p),unavailable);assert.equal(f.events.length,0);
 assert.equal(f.manifest().data.head.state.seq,1);w.close();
 f.behavior('normal');const r=await f.open({initial:undefined});assert.equal(r.status().head.state.seq,1);
 assert.deepEqual(f.accepts,[p.opId]);assert.equal((await r.apply(p)).duplicate,true);
 assert.equal(f.events.length,0);
 assert.equal((await r.flushOne(row=>({generation,receipt:row.receipt,digest:row.digest}))).ackedSeq,1);
});
test('higher/foreign current checkpoint, invalid signature and offline proof cannot expose state or replay older suffix',async t=>{
 const f=await fixture(t),w=await f.open();
 f.behavior('bad-signature');assert.deepEqual(await w.apply(op(initial,2)),{ok:false,error:'commit witness unconfirmed'});
 f.behavior('normal');f.setHigh({seq:2,digest:id(100)});
 assert.deepEqual(await w.reconcile(),{ok:false,error:'witness reconciliation required'});
 assert.deepEqual(w.status(),unavailable);assert.equal(f.accepts.length,1);assert.equal(f.events.length,0);w.close();
 const r=await f.open({initial:undefined});assert.deepEqual(r.status(),unavailable);
 assert.deepEqual(await r.flushOne(()=>assert.fail('unwitnessed journal escaped')),unavailable);
 f.behavior('offline');assert.deepEqual(await r.reconcile(),{ok:false,error:'witness reconciliation required'});
});
test('ordinary invalid command and initial offline/fault cases remain closed, no events',async t=>{
 const f=await fixture(t);f.behavior('offline');const w=await f.open();assert.deepEqual(w.status(),unavailable);
 f.behavior('normal');assert.deepEqual(await w.reconcile(),{ok:true});assert.equal((await w.apply({})).ok,false);
 assert.equal(w.status().ok,true);w.close();assert.deepEqual(w.status(),unavailable);
 await assert.rejects(f.open({initial:undefined,mode:'production'}),/synthetic witness boundary/);
 await assert.rejects(f.open({initial:undefined,witness:{mode:'production-witness'}}),/synthetic witness boundary/);
 const r=await f.open({initial:undefined,fault:s=>{if(s==='afterRename')throw Error('crash');}});
 assert.equal((await r.apply(op(initial,2))).ok,false);assert.deepEqual(r.status(),unavailable);
 assert.deepEqual(await r.reconcile(),{ok:false,error:'writer unavailable'});r.close();
 const again=await f.open({initial:undefined});assert.equal(again.status().head.state.seq,1);
 assert.equal(f.events.length,0);assert.equal(f.accepts.length,1);
});
test('second operation recovery uses exact prior digest and never leaks across projection delivery',async t=>{
 const f=await fixture(t),w=await f.open({notify:()=>{throw Error('SSE consumer failed');}});
 const first=await w.apply(op(initial,2));assert.equal(first.ok,true);
 let deliverStarted,release;const entered=new Promise(r=>deliverStarted=r);
 const flush=w.flushOne(async row=>{deliverStarted();await new Promise(r=>release=r);return {generation,receipt:row.receipt,digest:row.digest};});
 await entered;assert.equal(w.status().head.digest,first.envelope.digest);assert.deepEqual(await w.apply(op(first.envelope,3)),unavailable);
 assert.deepEqual(await w.flushOne(()=>assert.fail()),unavailable);release();assert.equal((await flush).ackedSeq,1);
 f.behavior('lose-before');const second=op(first.envelope,3);
 assert.deepEqual(await w.apply(second),{ok:false,error:'commit witness unconfirmed'});
 assert.equal(f.high().seq,1);
 f.behavior('normal');assert.deepEqual(await w.reconcile(),{ok:true});assert.equal(w.status().head.state.seq,2);
 assert.deepEqual(f.accepts,[op(initial,2).opId,second.opId]);w.close();
 assert.deepEqual(await w.reconcile(),{ok:false,error:'writer unavailable'});w.close();
 await assert.rejects(f.open({initial:undefined,identity:{...identity,extra:true}}),/synthetic witness boundary/);
 await assert.rejects(f.open({initial:undefined,genesis:'bad'}),/synthetic witness boundary/);
 await assert.rejects(f.open({initial:undefined,identity:{...identity,generation:'bad'}}),/synthetic witness boundary/);
});

test('default notification and outbox capacity are safe, malformed identity refused',async t=>{
 const f=await fixture(t),w=await f.open({notify:undefined,maxPending:1});
 const first=await w.apply(op(initial,2));assert.equal(first.ok,true);
 assert.equal((await w.apply(op(first.envelope,3))).error,'outbox full');
 assert.equal(w.status().ok,true);assert.equal(f.accepts.length,1);
 assert.equal((await w.flushOne(row=>({generation,receipt:row.receipt,digest:row.digest}))).ackedSeq,1);
 assert.equal((await w.apply(op(first.envelope,3))).ok,true);w.close();
 await assert.rejects(f.open({initial:undefined,identity:null}),/synthetic witness boundary/);
 await assert.rejects(f.open({initial:undefined,identity:Object.fromEntries(Object.entries(identity).map(([k,v])=>[k==='scope'?'wrong':k,v]))}),/synthetic witness boundary/);
 await assert.rejects(f.open({initial:undefined,witness:undefined}),/synthetic witness boundary/);
});

test('external rollback behind a durable acknowledged projection refuses without recertification',async t=>{
 const f=await fixture(t),w=await f.open();
 const first=await w.apply(op(initial,2));assert.equal(first.ok,true);
 assert.equal((await w.flushOne(row=>({generation,receipt:row.receipt,digest:row.digest}))).ackedSeq,1);
 w.close();f.setHigh(cp(initial));const restarted=await f.open({initial:undefined});
 assert.deepEqual(restarted.status(),unavailable);assert.equal(f.high().seq,0);assert.equal(f.accepts.length,1);
});
