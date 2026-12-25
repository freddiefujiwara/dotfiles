// Shared durable writer for the offline reference and explicit staging
// daemon. Never imported by the legacy distribution service.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {latestId} from './unified-journal.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const clone=structuredClone;
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=error=>({ok:false,error});
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const packet=data=>({data,digest:hash(data)});
const checkpoint=(data,seq)=>seq===0?data.genesis.digest:data.journal[seq-1]?.digest;
const MAX_MANIFEST_BYTES=32*1024*1024;

function syncDirectory(dir){
 const fd=fs.openSync(dir,'r');
 try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
// Linux process lifetime lock, only for a new explicitly selected test directory.
// Keep the same pathname permanently: an older wx-based writer cannot enter.
// Existing empty legacy sentinel is refused, never removed or converted.
function openKernelLock(lock,dir){
 const marker='whiteboard-flock-v1\n';
 const flags=fs.constants.O_RDWR|fs.constants.O_NOFOLLOW;
 let fd,created=false;
 try{fd=fs.openSync(lock,flags|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);created=true;}
 catch(e){if(e.code!=='EEXIST')throw e;fd=fs.openSync(lock,flags);}
 try{
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)!==0||st.nlink!==1||
     (!created&&(st.size!==Buffer.byteLength(marker)||fs.readFileSync(fd,'utf8')!==marker)))throw Error('unrecognized writer lock');
  const acquired=spawnSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','ignore',fd]});
  if(acquired.status!==0)throw Error('writer lock unavailable');
  const current=fs.lstatSync(lock);
  if(current.dev!==st.dev||current.ino!==st.ino)throw Error('writer lock replaced');
  if(created){fs.writeFileSync(fd,marker);fs.fsyncSync(fd);syncDirectory(dir);}
  return fd;
 }catch(e){fs.closeSync(fd);throw e;}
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

export function openPrototypeWriter(options){
 return openDurableWriter(options,true);
}
// Stage runtime calls this only after a verified remote generation/fence.
// An explicit private staging directory cannot be the legacy data directory.
export function openStageWriter(options){
 return openDurableWriter(options,false);
}
function openDurableWriter({directory,model,initial,anchor,expectedGenesisDigest,notify=()=>{},fault=()=>{},maxPending=100,kernelLock=false},synthetic){
 const parent=fs.realpathSync(os.tmpdir()),dir=fs.realpathSync(directory),stat=fs.statSync(dir);
 const named=synthetic?path.dirname(dir)===parent&&path.basename(dir).startsWith('whiteboard-writer-'):path.basename(dir).startsWith('whiteboard-unified-');
 if(directory!==dir||!named||!stat.isDirectory()||(stat.mode&0o077)!==0||stat.uid!==process.getuid()||!integer(maxPending)||maxPending===0)throw Error(synthetic?'private synthetic temporary directory required':'private unified staging directory required');
 const file=path.join(dir,'manifest.json'),lock=path.join(dir,'writer.lock');
 // An unclean exit leaves the lock intentionally. Never infer stale ownership
 // or remove a different process's lock. Future runtime needs OS-level fencing.
 const lockFd=kernelLock?openKernelLock(lock,dir):fs.openSync(lock,'wx',0o600);
 let data,closed=false,stopped=false,flushing=false;
 function close(){
  if(closed)return;
  closed=true;fs.closeSync(lockFd);if(!kernelLock){fs.unlinkSync(lock);syncDirectory(dir);}
 }
 function persist(next){
  const raw=JSON.stringify(packet(next));
  if(!synthetic&&Buffer.byteLength(raw)>MAX_MANIFEST_BYTES)throw Error('manifest capacity');
  const temp=path.join(dir,'manifest-'+randomUUID()+'.tmp');
  const fd=fs.openSync(temp,'wx',0o600);
  try{fs.writeFileSync(fd,raw);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fault('beforeRename');
  fs.renameSync(temp,file);
  fault('afterRename');
  syncDirectory(dir);
  fault('afterSync');
  data=next;
 }
 function checkAnchor(d){
  return (expectedGenesisDigest===undefined||d.genesis.digest===expectedGenesisDigest)&&exact(anchor,['generation','seq','digest'])&&anchor.generation===d.head.state.generation&&integer(anchor.seq)&&anchor.seq<=d.head.state.seq&&checkpoint(d,anchor.seq)===anchor.digest;
 }
 try{
  if(fs.existsSync(file)){
   if(initial!==undefined)throw Error('manifest already exists');
   const stat=fs.lstatSync(file);
   if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||(!synthetic&&stat.size>MAX_MANIFEST_BYTES))throw Error('invalid durable manifest file');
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
 // The durable receipt and original operation digest enable an exact replay
 // even after later operations have advanced the projection. No mutable alias.
 function committed(opId){const row=data.journal.find(r=>r.op.opId===opId);return row?clone(row):null;}
 // Internal recovery access; never expose directly via a public transport.
 function rowAt(seq){return integer(seq)&&seq>0&&seq<=data.journal.length?clone(data.journal[seq-1]):null;}
 return {apply,flushOne,status,close,committed,rowAt};
}
