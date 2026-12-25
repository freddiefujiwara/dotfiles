import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {inspectWhiteboardShadow as inspect} from '../.bin/whiteboard-shadow.mjs';
const board=text=>({schema:1,demo:true,objects:[{id:'label',type:'text',x:0,y:0,w:30,h:20,color:'#214267',text}]});
const hash=b=>createHash('sha256').update(JSON.stringify(b)).digest('hex');
const entry=(text,rev,extra={})=>({id:hash(board(text)),rev:String(rev),board:board(text),...extra});
const raw=(text,rev)=>({rev:String(rev),board:board(text)});
const snap=(options={})=>({complete:true,...options});
const codes=result=>result.diagnostics.map(d=>d.code);

test('stable edited ID is canonical; raw content never becomes a duplicate',()=>{
 const a=entry('original',20),updated={...a,board:board('edited'),contentId:hash(board('edited'))};
 const older=entry('older',10),future=entry('future',30,{inserted:true});
 const input=snap({raw:raw('original',25),history:[future,updated,older]});
 const before=structuredClone(input),r=inspect(input);
 assert.deepEqual(input,before);
 assert.equal(r.ready,true);
 assert.equal(r.liveId,a.id);
 assert.deepEqual(r.orderedIds,[future.id,a.id,older.id]);
 assert.equal(r.records[1].contentId,updated.contentId);
 assert.equal(r.records[1].rev,'20');
 assert.ok(!JSON.stringify(r).includes('edited'));
});
test('unregistered raw needs explicit admission; full archive never evicts',()=>{
 const history=Array.from({length:20},(_,i)=>entry('history'+i,100-i));
 const full=inspect(snap({raw:raw('new',101),history}));
 assert.equal(full.ready,false);
 assert.equal(full.liveId,null);
 assert.deepEqual(full.orderedIds,history.map(e=>e.id));
 assert.deepEqual(codes(full),['raw_live_unarchived_at_capacity']);
 const room=inspect(snap({raw:raw('new',101),history:history.slice(0,19)}));
 assert.equal(room.ready,false);
 assert.equal(room.records.length,20);
 assert.equal(room.records[0].source,'virtual-live');
 assert.deepEqual(codes(room),['raw_live_requires_admission']);
});
test('tombstoned raw cannot become live; previous candidate skips newer insert',()=>{
 const dead=entry('dead',20),older=entry('older',19),future=entry('future',21,{inserted:true});
 const input=snap({raw:raw('dead',20),history:[future,older],tombstones:{[dead.id]:'1'}});
 const r=inspect(input);
 assert.equal(r.liveId,null);
 assert.equal(r.suggestedLiveId,older.id);
 assert.deepEqual(codes(r),['raw_live_tombstoned']);
 assert.equal(inspect(snap({raw:raw('dead',20),tombstones:{[dead.id]:'generation'}})).suggestedLiveId,null);
});
test('same content in different stable IDs is not deduplicated or used to infer live',()=>{
 const content=board('same'),contentId=hash(content),a=entry('a',20,{board:content,contentId}),b=entry('b',10,{board:content,contentId});
 const r=inspect(snap({raw:raw('same',25),history:[a,b]}));
 assert.equal(r.liveId,null);
 assert.equal(r.records.length,2);
 assert.deepEqual(codes(r),['raw_live_ambiguous_content']);
});
test('wrong hash, duplicate IDs, tombstone overlap, sort mismatch and oversized snapshots fail closed',()=>{
 const a=entry('a',10),b=entry('b',20);
 assert.deepEqual(codes(inspect(snap({history:[a,b]}))),['history_order_mismatch']);
 assert.ok(codes(inspect(snap({history:[{...a,id:'invalid'}]}))).includes('invalid_history_entry'));
 const tied=[entry('tie1',20),entry('tie2',20)].sort((x,y)=>x.id.localeCompare(y.id));
 assert.equal(inspect(snap({history:tied})).ready,true);
 assert.deepEqual(inspect(snap({history:tied})).orderedIds,tied.map(e=>e.id));
 assert.ok(codes(inspect(snap({history:[a,a]}))).includes('duplicate_history_id'));
 assert.ok(codes(inspect(snap({history:[{...a,board:board('oops')}]}))).includes('history_hash_mismatch'));
 assert.ok(codes(inspect(snap({history:[a],tombstones:{[a.id]:'1'}}))).includes('history_tombstone_overlap'));
 assert.ok(codes(inspect(snap({history:Array.from({length:21},(_,i)=>entry('h'+i,100-i))}))).includes('history_over_capacity'));
});
test('pending queue blocks cutover; detects broken CAS chain without replay',()=>{
 const a=entry('a',10),edited={...a,board:board('edited'),contentId:hash(board('edited'))},later={...edited,board:board('later'),contentId:hash(board('later'))};
 const pending=[{expected:a.id,entry:edited},{expected:edited.contentId,entry:later}];
 const input=snap({history:[a],pending}),before=structuredClone(input);
 assert.deepEqual(codes(inspect(input)),['pending_queue_not_drained']);
 assert.deepEqual(input,before);
 assert.deepEqual(codes(inspect(snap({history:[edited],pending}))),['pending_queue_not_drained']); // persisted head, lost response
 assert.ok(codes(inspect(snap({history:[a],pending:[{...pending[0],expected:later.contentId}]}))).includes('pending_cas_mismatch'));
 assert.ok(codes(inspect(snap({history:[],pending}))).includes('invalid_pending_entry'));
});
test('only complete valid empty snapshots are ready; malformed inputs fail closed',()=>{
 assert.equal(inspect(snap()).ready,true);
 assert.equal(inspect({}).ready,false);
 assert.equal(inspect({complete:'true'}).ready,false);
 assert.ok(codes(inspect(snap({history:null}))).includes('invalid_snapshot'));
 assert.ok(codes(inspect(snap({history:[null]}))).includes('invalid_history_entry'));
 assert.ok(codes(inspect(snap({raw:{rev:'0',board:board('a')}}))).includes('invalid_raw_live'));
 assert.ok(codes(inspect(snap({tombstones:{bad:'1'}}))).includes('invalid_tombstone'));
});
