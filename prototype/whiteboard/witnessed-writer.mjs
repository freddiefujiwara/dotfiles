// Executable SYNTHETIC-ONLY visibility boundary for the future production
// writer. Legacy and actual staging daemons never import this module.
// No production listener, configuration or activation permission.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {openPrototypeWriter,openStageWriter} from './durable-writer.mjs';
import {createWitnessClient} from './production-witness.mjs';
const cp=head=>({seq:head.state.seq,digest:head.digest});
const fail=error=>({ok:false,error});
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fields=['scope','generation','owner','hostDigest','writerDirectoryDigest','proofDigest'];
export async function openWitnessedWriter({mode,directory,model,initial,genesis,identity,witness,notify=()=>{},fault=()=>{},maxPending,remoteAnchor}){
 if(mode!=='synthetic-commit-witness'||witness?.mode!=='synthetic-witness'||
    !identity||Object.keys(identity).length!==fields.length||!fields.every(k=>Object.hasOwn(identity,k))||
    !hex(genesis)||!hex(identity.generation))throw Error('synthetic witness boundary required');
 const fixed=structuredClone(identity);
 const client=createWitnessClient(witness);
 const opts={directory,model,initial,anchor:remoteAnchor??{generation:fixed.generation,seq:0,digest:genesis},expectedGenesisDigest:genesis,fault,maxPending};
 const daemon=remoteAnchor!==undefined;
 if(daemon&&(path.dirname(directory)!==fs.realpathSync(os.tmpdir())||!path.basename(directory).startsWith('whiteboard-unified-witness-')))throw Error('synthetic witness daemon directory required');
 const writer=daemon?openStageWriter(opts):openPrototypeWriter(opts);
 if(daemon&&writer.status().ackedSeq>remoteAnchor.seq){writer.close();throw Error('remote rollback behind durable acknowledgement');}
 let ready=false,busy=false,closed=false;
 async function proof(purpose,expected){
  // The private createWitnessClient resolves only after verifyWitness
  // validates exact pinned identity, purpose, nonce and checkpoint. It
  // cannot return an unsigned response or activation permission.
  await client(purpose,expected);
 }
 const certifyRead=checkpoint=>proof('checkpoint-read',{...fixed,checkpoint});
 function commitProof(head,row,previous){
  return proof('commit',{...fixed,previous,checkpoint:head,opId:row.op.opId});
 }
 function readable(){return ready&&!closed&&!writer.status().stopped;}
 function available(){return readable()&&!busy;}
 async function reconcile(){
  if(busy||closed||writer.status().stopped)return fail('writer unavailable');
  busy=true;ready=false;
  try{
   const head=cp(writer.status().head);
   try{await certifyRead(head);}catch{
    // Only a single withheld operation can be outstanding. The witness must
    // attest that the immediately preceding exact checkpoint is CURRENT.
    // If neither proof succeeds, do not guess, truncate, or try older rows.
    const row=writer.rowAt(head.seq);
    if(!row)throw Error('no pending commit');
    const previous={seq:head.seq-1,digest:head.seq===1?genesis:writer.rowAt(head.seq-1).digest};
    // A verified GAS projection or durable outbox ACK MUST never be ahead
    // of independent acceptance: do not retroactively certify it.
    if(previous.seq<Math.max(remoteAnchor?.seq??0,writer.status().ackedSeq))throw Error('witness behind confirmed projection');
    await certifyRead(previous);
    await commitProof(head,row,previous);
    await certifyRead(head);
   }
   ready=true;
   return {ok:true};
  }catch{return fail('witness reconciliation required');}
  finally{busy=false;}
 }
 async function apply(op){
  if(!available())return fail('witness boundary unavailable');
  busy=true;let result;
  try{
   const previous=cp(writer.status().head);
   result=writer.apply(op);
   if(!result.ok||result.duplicate){
    if(writer.status().stopped)ready=false;
    return result;
   }
   // The durable write is deliberately invisible while the independent
   // witness CAS is outstanding. No outbox delivery or notification can run.
   ready=false;
   const head=cp(result.envelope);
   await commitProof(head,writer.rowAt(head.seq),previous);
   await certifyRead(head);
   ready=true;
   try{notify(structuredClone(result),writer.status());}catch{}
   return structuredClone(result);
  }catch{ready=false;return fail('commit witness unconfirmed');}
  finally{busy=false;}
 }
 function status(){
  if(!readable())return fail('witness boundary unavailable');
  return {ok:true,...writer.status()};
 }
 async function flushOne(deliver){
  if(!available())return fail('witness boundary unavailable');
  busy=true;
  try{return await writer.flushOne(deliver);}
  finally{busy=false;}
 }
 function committed(opId){
  return readable()?writer.committed(opId):null;
 }
 function close(){
  if(busy)throw Error('witness operation in flight');
  if(!closed){closed=true;ready=false;writer.close();}
 }
 // Do not expose the raw writer or unwitnessed manifest, even when recovery
 // fails. Return only a closed-to-I/O handle that can reconcile explicitly.
 await reconcile();
 return {apply,status,flushOne,reconcile,committed,close};
}
