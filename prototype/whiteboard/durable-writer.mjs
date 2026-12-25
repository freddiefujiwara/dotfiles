// Offline reference only. Not imported by the running distribution server.
// The caller supplies a synthetic private temporary directory and a model.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {latestId} from './unified-journal.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const clone=structuredClone;
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=error=>({ok:false,error});
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const packet=data=>({data,digest:hash(data)});
const checkpoint=(data,seq)=>seq===0?data.genesis.digest:data.journal[seq-1]?.digest;

function syncDirectory(dir){
 const fd=fs.openSync(dir,'r');
 try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function validData(d,model){
 if(!exact(d,['genesis','head','journal','ackedSeq'])||!model.verify(d.genesis)||d.genesis.state.seq!==0||
    !model.verify(d.head)||!Array.isArray(d.journal)||!integer(d.ackedSeq)||d.ackedSeq>d.journal.length)return false;
 let head=d.genesis;
 // Replay all operations, not just verify the final JSON checksum.
 for(const row of d.journal){
  if(!exact(row,['op','receipt','digest']))return false;
  const r=model.apply(head,row.op);
  if(!r.ok||r.duplicate||!eq(r.receipt,row.receipt)||r.envelope.digest!==row.digest)return false;
  head=r.envelope;
 }
 return eq(head,d.head);
}

export function openPrototypeWriter({directory,model,initial,anchor,notify=()=>{},fault=()=>{},maxPending=100}){
 const parent=fs.realpathSync(os.tmpdir()),dir=fs.realpathSync(directory);
 if(directory!==dir||path.dirname(dir)!==parent||!path.basename(dir).startsWith('whiteboard-writer-')||
    !fs.statSync(dir).isDirectory()||(fs.statSync(dir).mode&0o077)!==0||!integer(maxPending)||maxPending===0)throw Error('private synthetic temporary directory required');
 const file=path.join(dir,'manifest.json'),lock=path.join(dir,'writer.lock');
 // An unclean exit leaves the lock intentionally. Never infer stale ownership
 // or remove a different process's lock. Future runtime needs OS-level fencing.
 const lockFd=fs.openSync(lock,'wx',0o600);
 let data,closed=false,stopped=false,flushing=false;
 function close(){
  if(closed)return;
  closed=true;fs.closeSync(lockFd);fs.unlinkSync(lock);syncDirectory(dir);
 }
 function persist(next){
  const temp=path.join(dir,'manifest-'+randomUUID()+'.tmp');
  const fd=fs.openSync(temp,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(packet(next)));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fault('beforeRename');
  fs.renameSync(temp,file);
  fault('afterRename');
  syncDirectory(dir);
  fault('afterSync');
  data=next;
 }
 function checkAnchor(d){
  return exact(anchor,['generation','seq','digest'])&&anchor.generation===d.head.state.generation&&integer(anchor.seq)&&anchor.seq<=d.head.state.seq&&checkpoint(d,anchor.seq)===anchor.digest;
 }
 try{
  if(fs.existsSync(file)){
   if(initial!==undefined)throw Error('manifest already exists');
   const p=JSON.parse(fs.readFileSync(file,'utf8'));
   if(!exact(p,['data','digest'])||hash(p.data)!==p.digest||!validData(p.data,model))throw Error('invalid durable manifest');
   if(!checkAnchor(p.data))throw Error('generation or rollback anchor mismatch');
   // A previous rename could have returned an ambiguous result before fsync.
   // Confirm the observed files before accepting any new operations.
   const fd=fs.openSync(file,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
   syncDirectory(dir);data=p.data;
  }else{
   const d={genesis:initial,head:initial,journal:[],ackedSeq:0};
   if(!validData(d,model)||!checkAnchor(d))throw Error('invalid bootstrap or anchor');
   persist(clone(d));
  }
 }catch(e){close();throw e;}

 function status(){
  // A read projection only; latest is never an additional manifest field.
  return {head:clone(data.head),latestId:latestId(data.head),ackedSeq:data.ackedSeq,pending:data.journal.length-data.ackedSeq,stopped:closed||stopped};
 }
 function commit(next){
  try{persist(next);return true;}catch{stopped=true;return false;}
 }
 function apply(op){
  if(closed||stopped)return fail('writer stopped');
  const result=model.apply(data.head,op);
  if(!result.ok||result.duplicate)return result;
  if(data.journal.length-data.ackedSeq>=maxPending)return fail('outbox full');
  const next={...data,head:result.envelope,journal:[...data.journal,{op:clone(op),receipt:result.receipt,digest:result.envelope.digest}]};
  if(!commit(next))return fail('commit unconfirmed');
  // Callback represents future SSE; never send before durable commit.
  // A notification failure cannot roll back a committed operation.
  try{notify(clone(result));}catch{}
  return clone(result);
 }
 async function flushOne(deliver){
  if(closed||stopped)return fail('writer stopped');
  if(flushing)return fail('outbox busy');
  const row=data.journal[data.ackedSeq];
  if(!row)return {ok:true,empty:true};
  flushing=true;
  async function settle(){
   // Only the precise oldest committed operation, never an inferred replay.
   const ack=await deliver(clone(row));
   if(closed||stopped)return fail('writer stopped');
   // The future GAS adapter must report the ORIGINAL operation digest even
   // when a duplicate response returns a later projection snapshot.
   if(!exact(ack,['generation','receipt','digest'])||ack.generation!==data.head.state.generation||
      !eq(ack.receipt,row.receipt)||ack.digest!==row.digest)return fail('outbox acknowledgement unconfirmed');
   const next={...data,ackedSeq:data.ackedSeq+1};
   if(!commit(next))return fail('commit unconfirmed');
   return {ok:true,ackedSeq:data.ackedSeq};
  }
  let outcome;
  try{outcome=await settle();}catch{outcome=fail('outbox delivery unconfirmed');}
  finally{flushing=false;}
  return outcome;
 }
 return {apply,flushOne,status,close};
}
