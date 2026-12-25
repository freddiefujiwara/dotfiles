import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {prepareUnifiedMigration as prepare,UnifiedMigrationError} from '../prototype/whiteboard/prepare-unified-migration.mjs';
import {createJournalModel,latestId} from '../prototype/whiteboard/unified-journal.mjs';

const source=fs.readFileSync(new URL('../.bin/whiteboard-server.mjs',import.meta.url),'utf8');
const start=source.indexOf('function validate(s)'),end=source.indexOf('\nconst clients',start);
assert.ok(start>=0&&end>start);
const validate=vm.runInNewContext(source.slice(start,end)+'\nvalidate');
const normalize=board=>JSON.parse(JSON.stringify(validate(board)));
const model=createJournalModel(normalize);
const board=text=>normalize({schema:1,demo:true,objects:[{id:'label',type:'text',x:0,y:0,w:100,h:20,color:'#214267',text}]});
const hash=board=>createHash('sha256').update(JSON.stringify(board)).digest('hex');
const entry=(text,rev,extra={})=>({id:hash(board(text)),rev:String(rev),board:board(text),...extra});
const raw=(text,rev)=>({rev:String(rev),board:board(text)});
const generation='a'.repeat(64);
const snapshot=(extra={})=>({raw:null,history:[],tombstones:{},pending:[],complete:true,generation,confirmTail:null,...extra});
const convert=input=>prepare(input,normalize);
const reject=(input,code,diagnostic)=>assert.throws(()=>convert(input),error=>{
 assert.ok(error instanceof UnifiedMigrationError);
 assert.equal(error.code,code);
 if(diagnostic)assert.ok(error.diagnostics.some(d=>d.code===diagnostic));
 return true;
});
const invariant=(input,diagnostic)=>reject(input,'legacy_invariant_violation',diagnostic);
function assertModel(input){
 const prepared=convert(input),result=model.initialize(prepared);
 assert.equal(result.ok,true,JSON.stringify(result));
 assert.equal(model.verify(result.envelope),true);
 assert.equal(latestId(result.envelope),input.confirmTail);
 assert.equal(result.envelope.state.records.length,prepared.records.length);
 assert.deepEqual(Object.keys(prepared).sort(),['complete','generation','records','tombstones']);
 return prepared;
}

test('migrate an edited raw live stable ID once, preserve the edited bytes and legacy revision',()=>{
 const original=entry('raw',20),edited=board('edited'),old=entry('older',10);
 const input=snapshot({raw:raw('raw',25),history:[{...original,board:edited,contentId:hash(edited)},old],confirmTail:original.id});
 const before=structuredClone(input),prepared=assertModel(input);
 assert.deepEqual(input,before);
 assert.deepEqual(prepared.records,[{id:old.id,contentId:old.id,version:1,order:10,inserted:false,board:old.board},
  {id:original.id,contentId:hash(edited),version:1,order:20,inserted:false,board:edited}]);
 prepared.records[1].board.objects[0].text='mutation outside converter';
 assert.deepEqual(input,before);
});

test('old newest-first order reverses exactly including equal-revision tie and newer inserts; tail must be confirmed',()=>{
 const old=entry('old',10),a=entry('tie-a',20),b=entry('tie-b',20),future=entry('future',30,{inserted:true});
 const tied=[a,b].sort((x,y)=>x.id.localeCompare(y.id)),history=[future,...tied,old];
 const input=snapshot({raw:raw('tie-a',23),history,confirmTail:a.id});
 reject(input,'tail_selection_confirmation_mismatch','tail_selection_changed');
 const prepared=assertModel({...input,confirmTail:future.id});
 assert.deepEqual(prepared.records.map(r=>r.id),[old.id,...tied.map(r=>r.id).reverse(),future.id]);
 assert.deepEqual(prepared.records.map(r=>r.order),[10,20,20,30]);
 assert.equal(prepared.records.at(-1).inserted,true);
 // The legacy input must already be ordered. Do not sort malformed snapshots into acceptance.
 invariant({...input,history:[old,...tied,future],confirmTail:future.id},'history_order_mismatch');
});

test('raw admission is opt-in, exact and non-pruning; capacity, tombstone and ambiguous content are rejected',()=>{
 const history=Array.from({length:19},(_,i)=>entry('history-'+i,100-i));
 const live=raw('not in archive',101),liveId=hash(live.board);
 const input=snapshot({raw:live,history,confirmTail:liveId});
 reject(input,'raw_live_requires_admission','raw_live_requires_admission');
 const accepted=assertModel({...input,admitRaw:true});
 assert.equal(accepted.records.length,20);
 assert.equal(accepted.records.at(-1).id,liveId);
 assert.deepEqual(accepted.records.at(-1).board,live.board);
 assert.deepEqual(accepted.records.slice(0,-1).map(r=>r.id),history.map(r=>r.id).reverse());
 invariant({...input,admitRaw:true,history:[...history,entry('extra',1)]},'raw_live_unarchived_at_capacity');
 invariant({...input,admitRaw:true,tombstones:{[liveId]:'1'}},'raw_live_tombstoned');
 const alreadyEdited=entry('another stable ID',110,{contentId:liveId,board:live.board});
 invariant({...input,admitRaw:true,history:[alreadyEdited,...history.slice(0,18)]},'raw_live_ambiguous_content');
 const adm=assertModel(snapshot({raw:live,history:[],admitRaw:true,confirmTail:liveId}));
 assert.equal(adm.records.length,1);
 reject(snapshot({raw:live,history:[{id:liveId,rev:'101',board:live.board}],admitRaw:true,confirmTail:liveId}),'unexpected_raw_admission');
});

test('equal content under distinct stable IDs remains two records; all tombstone generations survive',()=>{
 const content=board('same'),contentId=hash(content),a=entry('a',2,{board:content,contentId}),b=entry('b',1,{board:content,contentId});
 const markers={[hash(board('deleted b'))]:'1',[hash(board('deleted a'))]:'aa000000-0000-4000-8000-000000000000'};
 const input=snapshot({raw:raw('a',3),history:[a,b],tombstones:markers,confirmTail:a.id});
 const migrated=assertModel(input);
 assert.deepEqual(migrated.records.map(r=>r.id),[b.id,a.id]);
 assert.deepEqual(migrated.records.map(r=>r.contentId),[contentId,contentId]);
 assert.deepEqual(Object.fromEntries(migrated.tombstones.map(r=>[r.id,r.marker])),markers);
 assert.ok(migrated.tombstones.every(t=>t.kind==='legacy'));
});

test('pending queue, corrupt hash, duplicate ID, tombstone overlap and oversize are fail-closed',()=>{
 const a=entry('one',10),edit=board('two'),pending=[{expected:a.id,entry:{...a,board:edit,contentId:hash(edit)}}];
 const input=snapshot({raw:raw('one',10),history:[a],pending,confirmTail:a.id});
 invariant(input,'pending_queue_not_drained');
 invariant({...input,pending:[],history:[{...a,board:edit}]},'history_hash_mismatch');
 invariant({...input,pending:[],history:[a,a]},'duplicate_history_id');
 invariant({...input,pending:[],tombstones:{[a.id]:'1'}},'history_tombstone_overlap');
 invariant({...input,pending:[],history:Array.from({length:21},(_,i)=>entry('h'+i,100-i))},'history_over_capacity');
 invariant({...input,pending:[],tombstones:{bad:'1'}},'invalid_tombstone');
});

test('only full explicit snapshot, canonical boards, valid generation and exact tail approval are accepted',()=>{
 assert.deepEqual(assertModel(snapshot()),{generation,records:[],tombstones:[],complete:true});
 const a=entry('a',10);
 reject(snapshot({history:[a]}),'tail_selection_confirmation_mismatch');
 assert.equal(assertModel(snapshot({history:[a],confirmTail:a.id})).records.length,1);
 for(const key of ['raw','history','tombstones','pending','complete','generation','confirmTail']){
  const input=snapshot();delete input[key];reject(input,'invalid_migration_snapshot');
 }
 reject(snapshot({complete:false}),'invalid_migration_snapshot');
 reject(snapshot({generation:'not a generation'}),'invalid_migration_snapshot');
 reject(snapshot({tombstones:new Map()}),'invalid_migration_snapshot');
 reject(snapshot({extraLegacyQueue:[]}),'invalid_migration_snapshot');
 reject(snapshot({history:[{...a,contentId:null}],confirmTail:a.id}),'invalid_history_entry');
 reject(snapshot({history:[{...a,inserted:'true'}],confirmTail:a.id}),'invalid_history_entry');
 // The legacy validator would supply a missing color. Migration must not
 // silently change representation/hash.
 const noncanonical={...a,board:structuredClone(a.board)};
 delete noncanonical.board.objects[0].color;
 noncanonical.id=hash(noncanonical.board);
 reject(snapshot({history:[noncanonical],confirmTail:noncanonical.id}),'noncanonical_board');
 const invalid={...a,board:structuredClone(a.board)};
 invalid.board.objects[0].w=-1;
 reject(snapshot({raw:{rev:'1',board:invalid.board}}),'noncanonical_board');
 invariant(snapshot({raw:raw('a','0'),history:[a],confirmTail:a.id}),'invalid_raw_live');
 reject(snapshot({history:[a],confirmTail:'f'.repeat(64)}),'tail_selection_confirmation_mismatch');
});
