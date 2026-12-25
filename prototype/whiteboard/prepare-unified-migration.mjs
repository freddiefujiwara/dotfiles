// Pure bootstrap conversion only. No legacy loader, network, filesystem,
// deployment, secret handling or automatic admission/restoration.
import {createHash} from 'node:crypto';
import {inspectWhiteboardShadow} from '../../.bin/whiteboard-shadow.mjs';

const idOk=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const own=(value,key)=>Object.hasOwn(value,key);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const hash=board=>createHash('sha256').update(JSON.stringify(board)).digest('hex');
const required=['raw','history','tombstones','pending','complete','generation','confirmTail'];
const allowed=new Set([...required,'admitRaw']);
export class UnifiedMigrationError extends Error{
 constructor(code,diagnostics=[]){super(code);this.name='UnifiedMigrationError';this.code=code;this.diagnostics=diagnostics;}
}
const reject=(code,diagnostics)=>{throw new UnifiedMigrationError(code,diagnostics);};

// Return exactly the ordered-tail model's initialize input. The complete
// snapshot must have been explicitly captured/fenced by a separate caller.
// admitRaw:true approves admission of the supplied non-tombstoned raw board;
// confirmTail:<id|null> approves the exact ordered tail, including changes
// from legacy raw live and an explicitly empty timeline.
export function prepareUnifiedMigration(input,normalize){
 if(!plain(input)||!required.every(k=>own(input,k))||Object.keys(input).some(k=>!allowed.has(k))||
    input.complete!==true||!idOk(input.generation)||typeof normalize!=='function'||
    !Array.isArray(input.history)||!Array.isArray(input.pending)||!plain(input.tombstones)||
    (input.raw!==null&&!plain(input.raw))||
    (own(input,'admitRaw')&&typeof input.admitRaw!=='boolean')||
    (input.confirmTail!==null&&!idOk(input.confirmTail)))reject('invalid_migration_snapshot');
 const snapshot=structuredClone(input);
 // Unlike the shadow (which fingerprints already validated producer JSON),
 // require exact canonical bytes using the real supplied board validator.
 function checkBoard(board){
  try{
   const encoded=JSON.stringify(board);
   if(encoded===undefined||JSON.stringify(normalize(structuredClone(board)))!==encoded)reject('noncanonical_board');
  }catch{reject('noncanonical_board');}
 }
 for(const entry of snapshot.history){
  if(!plain(entry)||(own(entry,'inserted')&&typeof entry.inserted!=='boolean')||
     (own(entry,'contentId')&&!idOk(entry.contentId)))reject('invalid_history_entry');
  checkBoard(entry.board);
 }
 if(snapshot.raw!==null)checkBoard(snapshot.raw.board);
 const shadow=inspectWhiteboardShadow(snapshot);
 const admission=shadow.diagnostics.find(d=>d.code==='raw_live_requires_admission');
 const blocking=shadow.diagnostics.filter(d=>d.code!=='raw_live_requires_admission');
 if(blocking.length)reject('legacy_invariant_violation',shadow.diagnostics);
 if(admission&&snapshot.admitRaw!==true)reject('raw_live_requires_admission',shadow.diagnostics);
 if(!admission&&snapshot.admitRaw===true)reject('unexpected_raw_admission');
 // Shadow already checked old newest-first ordering and identity. Reverse
 // it exactly: ascending legacy rev, descending ID for ties. Preserve rev
 // as numeric order; no re-ranking/silent reordering or content dedup.
 const source=new Map(snapshot.history.map(entry=>[entry.id,entry]));
 if(admission)source.set(admission.id,{id:admission.id,rev:snapshot.raw.rev,board:snapshot.raw.board});
 const records=shadow.records.slice().reverse().map(meta=>{
  const entry=source.get(meta.id);
  return {id:meta.id,contentId:meta.contentId,version:1,order:Number(meta.rev),inserted:meta.inserted,board:structuredClone(entry.board)};
 });
 if(records.length!==snapshot.history.length+Number(Boolean(admission)))reject('record_count_mismatch');
 const latestId=records.at(-1)?.id??null;
 if(snapshot.confirmTail!==latestId)reject('tail_selection_confirmation_mismatch',
  [{code:'tail_selection_changed',legacyLiveId:shadow.liveId,latestId}]);
 const tombstones=Object.entries(snapshot.tombstones).sort(([a],[b])=>a.localeCompare(b)).map(([id,marker])=>({id,kind:'legacy',marker}));
 return {generation:snapshot.generation,records,tombstones,complete:true};
}
