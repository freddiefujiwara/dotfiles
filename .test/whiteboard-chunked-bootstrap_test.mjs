import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createJournalModel} from '../prototype/whiteboard/unified-journal.mjs';
import {normalizeCutoverBoard as normalize} from '../prototype/whiteboard/production-cutover-dry-run.mjs';
import {splitBootstrapJson,planBootstrap,importBootstrap} from '../prototype/whiteboard/chunked-bootstrap.mjs';
const generation='a'.repeat(64),key='k'.repeat(64),owner='00000000-0000-4000-8000-000000000001';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex'),model=createJournalModel(normalize);
const snapshot={generation,records:[],tombstones:[],complete:true};
const record=(i,len=36000,n=1)=>{
 const board=normalize({schema:1,demo:true,objects:Array.from({length:n},(_,j)=>({id:'img'+j,type:'image',x:0,y:0,w:100,h:20,text:'synthetic '+i+'🗺️',src:'data:image/png;base64,'+'A'.repeat(len)}))});
 return {id:i.toString(16).padStart(64,'0'),contentId:hash(board),version:1,order:i,inserted:false,board};
};
const large={...snapshot,records:Array.from({length:16},(_,i)=>record(i+1))};
const plan=s=>planBootstrap({snapshot:s,model,generation,key});
function remote(p){
 let chunks=[],sealed=false,begun=false,totalChars=0,totalChunks=0,loss=null,alter=null,calls=[];
 const progress=(duplicate,sealed=false)=>({ok:true,generation,expectedDigest:p.envelope.digest,nextIndex:chunks.length,receivedChars:chunks.join('').length,duplicate,sealed});
 const seal=()=>({ok:true,generation,authority:'distributor',mode:'staging-isolated',claimed:true,claimedOwner:owner,pendingCount:0,pending:[],blocked:null,confirmed:p.envelope});
 const gas=async(action,b)=>{
  calls.push({action,b});assert.equal(b.owner,owner);let r;
  if(action==='journal_bootstrap_begin'){
   assert.equal(b.expectedDigest,p.envelope.digest);
   if(begun){assert.equal(b.totalChars,totalChars);assert.equal(b.totalChunks,totalChunks);}
   else{totalChars=b.totalChars;totalChunks=b.totalChunks;}
   r=progress(begun,sealed);begun=true;
  }else if(action==='journal_bootstrap_chunk'){
   assert.equal(b.expectedDigest,p.envelope.digest);assert.ok(b.data.length<=60000);
   if(b.index<chunks.length){assert.equal(b.data,chunks[b.index]);r=progress(true);}
   else {assert.equal(b.index,chunks.length);chunks.push(b.data);r=progress(false);}
  }else if(action==='journal_bootstrap_seal'){
   assert.equal(b.expectedDigest,p.envelope.digest);assert.equal(chunks.length,totalChunks);assert.equal(chunks.join('').length,totalChars);
   assert.deepEqual(model.initialize(JSON.parse(chunks.join(''))).envelope,p.envelope);sealed=true;r=seal();
  }else assert.fail(action);
  if(loss===action){loss=null;throw Error('simulated response loss');}
  return alter?.(action,r)??r;
 };
 return {gas,calls,get sealed(){return sealed;},lose:a=>loss=a,alter:f=>alter=f};
}
const execute=(p,gas)=>importBootstrap({plan:p,owner,generation,gas});

test('small bootstrap preserves existing single init; invalid generation and oversized genesis fail before transfer',async()=>{
 const p=plan(snapshot);assert.equal(p.mode,'direct');
 const calls=[];await execute(p,async(...args)=>calls.push(args));assert.deepEqual(calls,[['journal_init',{snapshot,owner}]]);
 assert.throws(()=>planBootstrap({snapshot,model,generation:'b'.repeat(64),key}),/invalid bootstrap/);
 assert.throws(()=>plan({...snapshot,complete:false}),/invalid bootstrap/);
 assert.throws(()=>plan({...snapshot,records:[record(1,119000,40),record(2,119000,40)]}),/manifest capacity/);
 await assert.rejects(importBootstrap({plan:p,owner:'wrong',generation,gas:()=>assert.fail()}),/authority/);
 await assert.rejects(importBootstrap({plan:p,owner,generation:'b'.repeat(64),gas:()=>assert.fail()}),/authority/);
});
test('large >564443 byte snapshot plans safe bounded serialized chunks and preserves exact head',()=>{
 const p=plan(large);assert.equal(p.mode,'chunked');assert.ok(Buffer.byteLength(JSON.stringify(large))>564443);
 assert.equal(p.chunks.join(''),JSON.stringify(large));assert.equal(p.totalChars,JSON.stringify(large).length);
 assert.ok(p.chunks.every(data=>data.length<=60000));assert.equal(p.envelope.state.records.length,16);
 assert.throws(()=>planBootstrap({snapshot:large,model,generation,key:'x'.repeat(220000)}),/request exceeds limit/);
 const a='x'.repeat(59999)+'🗺'+'z';const parts=splitBootstrapJson(a);assert.equal(parts[0].length,59999);assert.equal(parts.join(''),a);
 const max='x'.repeat(8*1024*1024);const bounded=splitBootstrapJson(max);assert.equal(bounded.length,140);assert.equal(bounded.join(''),max);
 for(const bad of [null,'','x'.repeat(8*1024*1024+1)])assert.throws(()=>splitBootstrapJson(bad),/size exceeds limit/);
});
test('exact prefix replay after begin, chunk or seal response loss; no earlier seal',async()=>{
 const p=plan(large);
 for(const loss of ['journal_bootstrap_begin','journal_bootstrap_chunk','journal_bootstrap_seal']){
  const f=remote(p);f.lose(loss);await assert.rejects(execute(p,f.gas),/response loss/);
  assert.equal(f.sealed,loss==='journal_bootstrap_seal');
  const before=f.calls.length;await execute(p,f.gas);assert.equal(f.sealed,true);
  assert.equal(f.calls[before].action,'journal_bootstrap_begin');assert.equal(f.calls.at(-1).action,'journal_bootstrap_seal');
  if(loss==='journal_bootstrap_chunk')assert.deepEqual(f.calls[before+1],f.calls[1]);
 }
});
test('false progress or seal cannot authorize startup; rejects identity, digest, cursor and acknowledgements',async()=>{
 const p=plan(large);
 for(const patch of [{ok:false},{generation:'b'.repeat(64)},{expectedDigest:'b'.repeat(64)},{nextIndex:999},{nextIndex:-1},{receivedChars:1},{duplicate:null},{sealed:null},{sealed:true,duplicate:false},{extra:true}]){
  const f=remote(p);f.alter((action,r)=>action==='journal_bootstrap_begin'?{...r,...patch}:r);
  await assert.rejects(execute(p,f.gas),/progress unconfirmed/);assert.equal(f.calls.length,1);assert.equal(f.sealed,false);
 }
 const falseReservation=remote(p);falseReservation.alter((action,r)=>action==='journal_bootstrap_begin'?{...r,nextIndex:1,receivedChars:p.chunks[0].length}:r);await assert.rejects(execute(p,falseReservation.gas),/reservation unconfirmed/);
 const replay=remote(p);replay.lose('journal_bootstrap_chunk');await assert.rejects(execute(p,replay.gas),/response loss/);replay.alter((action,r)=>action==='journal_bootstrap_chunk'?{...r,duplicate:false}:r);await assert.rejects(execute(p,replay.gas),/chunk acknowledgement/);
 for(const patch of [{duplicate:true},{sealed:true,duplicate:true,nextIndex:p.chunks.length,receivedChars:p.totalChars}]){
  const f=remote(p);f.alter((action,r)=>action==='journal_bootstrap_chunk'?{...r,...patch}:r);
  await assert.rejects(execute(p,f.gas),/chunk acknowledgement/);assert.equal(f.sealed,false);
 }
 for(const patch of [{ok:false},{generation:'b'.repeat(64)},{authority:'gas'},{mode:'production'},{claimed:false},{claimedOwner:'wrong'},{pendingCount:1},{pending:null},{pending:[{}]},{blocked:'conflict'},{confirmed:{}}]){
  const f=remote(p);f.alter((action,r)=>action==='journal_bootstrap_seal'?{...r,...patch}:r);
  await assert.rejects(execute(p,f.gas),/seal unconfirmed/);
 }
 await assert.rejects(execute({...p,mode:'other'},()=>assert.fail()),/invalid bootstrap transport/);
 const rehearsal=remote(p);rehearsal.alter((action,r)=>action==='journal_bootstrap_seal'?{...r,mode:'staging-cutover-rehearsal'}:r);
 await importBootstrap({plan:p,owner,generation,gas:rehearsal.gas,remoteMode:'staging-cutover-rehearsal'});
 await assert.rejects(importBootstrap({plan:p,owner,generation,gas:()=>assert.fail(),remoteMode:'production'}),/authority/);
});
