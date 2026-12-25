// Pure, non-mutating phase-1 inspection of synthetic/explicitly supplied
// legacy snapshots. This is NOT a migration, API, data loader, or writer.
import { createHash } from 'node:crypto';

const LIMIT=20;
const idOk=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const revOk=rev=>typeof rev==='string'&&/^\d{1,13}$/.test(rev)&&Number(rev)>0;
const digest=board=>createHash('sha256').update(JSON.stringify(board)).digest('hex');
const canonicalShape=board=>board?.schema===1&&board.demo===true&&Array.isArray(board.objects);
const order=(a,b)=>Number(b.rev)-Number(a.rev)||a.id.localeCompare(b.id);

// Board JSON must already be validated/normalized by the legacy producers.
// A hash verifies that exact representation, not the full board schema.
// tombstones is an explicitly complete generation map for the snapshot;
// history_list's deletedIds subset alone cannot satisfy this contract.
export function inspectWhiteboardShadow({raw=null,history=[],tombstones={},pending=[],complete=false}={}){
 const diagnostics=[],records=new Map(),deleted=new Map(),pendingTail=new Map(),virtualRecords=[];
 const note=(code,id)=>diagnostics.push({code,...(idOk(id)?{id}:{})});
 if(complete!==true)note('snapshot_not_confirmed_complete');
 if(!Array.isArray(history)||!Array.isArray(pending)||!tombstones||typeof tombstones!=='object'||Array.isArray(tombstones)){
  return {ready:false,liveId:null,orderedIds:[],records:[],diagnostics:[...diagnostics,{code:'invalid_snapshot'}]};
 }
 for(const [id,generation] of Object.entries(tombstones)){
  if(!idOk(id)||typeof generation!=='string'||!generation){note('invalid_tombstone',id);continue;}
  deleted.set(id,generation);
 }
 for(const e of history){
  if(!e||!idOk(e.id)||!revOk(e.rev)||!idOk(e.contentId??e.id)||!canonicalShape(e.board)){
   note('invalid_history_entry',e?.id);continue;
  }
  if(records.has(e.id)){note('duplicate_history_id',e.id);continue;}
  if(digest(e.board)!==(e.contentId??e.id)){note('history_hash_mismatch',e.id);continue;}
  if(deleted.has(e.id)){note('history_tombstone_overlap',e.id);continue;}
  records.set(e.id,{id:e.id,contentId:e.contentId??e.id,rev:e.rev,inserted:e.inserted===true,source:'history'});
 }
 if(history.length>LIMIT)note('history_over_capacity');
 const archiveOrder=[...records.values()].sort(order);
 // The existing queue can contain an already persisted head after response
 // loss. Do not replay, drop, or assume it is safe to migrate.
 for(const job of pending){
  const e=job?.entry,existing=records.get(e?.id),previous=pendingTail.get(e?.id)??existing?.contentId;
  if(!existing||deleted.has(e?.id)||!idOk(job?.expected)||!idOk(e?.contentId)||!canonicalShape(e?.board)||digest(e.board)!==e.contentId||
     e.rev!==existing.rev||(e.inserted===true)!==existing.inserted){
   note('invalid_pending_entry',e?.id);continue;
  }
  if(job.expected!==previous&&e.contentId!==previous)note('pending_cas_mismatch',e.id);
  pendingTail.set(e.id,e.contentId);
 }
 if(pending.length)note('pending_queue_not_drained');

 let liveId=null,suggestedLiveId=null;
 if(raw!==null){
  if(!revOk(raw?.rev)||!canonicalShape(raw?.board)){note('invalid_raw_live');}
  else{
   const id=digest(raw.board),entry=records.get(id);
   if(deleted.has(id)){
    note('raw_live_tombstoned',id);
    // Advisory only: preserve previous-arrow semantics, never restore it.
    suggestedLiveId=archiveOrder.find(e=>e.id!==id&&!(e.inserted&&Number(e.rev)>Number(raw.rev)))?.id??null;
   }else if(entry){
    liveId=id;
    // Same stable ID: edited history wins; raw is only compatibility baseline.
    // This divergence itself is expected after a legacy current edit.
   }else if(archiveOrder.some(e=>e.contentId===id)){
    // Matching another record's content cannot identify its stable ID.
    note('raw_live_ambiguous_content',id);
   }else if(history.length>=LIMIT){
    note('raw_live_unarchived_at_capacity',id);
   }else{
    // Preview a potential admission only. Never actually creates a record.
    liveId=id;
    virtualRecords.push({id,contentId:id,rev:raw.rev,inserted:false,source:'virtual-live'});
    note('raw_live_requires_admission',id);
   }
  }
 }
 const all=[...archiveOrder,...virtualRecords].sort(order);
 // A snapshot's supplied ordering is a separate invariant from sorted output.
 const suppliedIds=history.map(e=>e?.id);
 if(suppliedIds.length===archiveOrder.length&&suppliedIds.some((id,i)=>id!==archiveOrder[i].id))note('history_order_mismatch');
 return {ready:diagnostics.length===0,liveId,suggestedLiveId,orderedIds:all.map(e=>e.id),
  records:all,diagnostics};
}
