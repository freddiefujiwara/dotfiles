import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryQueue} from '../.bin/whiteboard-history-queue.mjs';
function fixture(write,initial=[]){
 let saved=initial, callbacks=[], notices=[];
 const queue=createHistoryQueue({load:()=>saved,save:next=>{saved=next;},write,notify:(...args)=>notices.push(args),hash:b=>b.text,schedule:fn=>{callbacks.push(fn);return callbacks.length;}});
 const step=async()=>{callbacks.shift()();await new Promise(resolve=>setImmediate(resolve));};
 return {queue,step,notices,saved:()=>saved};
}
const base={id:'a',rev:'1',board:{text:'a'}};
test('acceptance persists before notifying, chains CAS, is idempotent',async()=>{
 const f=fixture(async job=>({ok:true,entry:job.entry}));
 assert.equal(f.queue.accept(base,'a',{text:'b'}).pending,true);
 assert.equal(f.saved().length,1);
 assert.equal(f.notices[0][1].contentId,'b');
 assert.equal(f.queue.accept(base,'a',{text:'c'}).error,'history conflict');
 assert.equal(f.queue.accept(base,'b',{text:'c'}).pending,true);
 assert.equal(f.queue.accept(base,'b',{text:'c'}).pending,true);
 assert.equal(f.saved().length,2);
 assert.equal(f.saved()[1].expected,'b');
 assert.equal(f.queue.accept(base,'c',{text:'d'}).pending,true);
 assert.equal(f.saved().length,2);assert.equal(f.saved()[1].expected,'b');
 await f.step();assert.equal(f.queue.pending('a').contentId,'d');
 await f.step();assert.equal(f.queue.pending('a'),undefined);
 assert.deepEqual(f.saved(),[]);
});
test('retry retains durable work and conflict drops dependent edits only',async()=>{
 let fail=true;const f=fixture(async job=>fail?{ok:false,error:'busy'}:{ok:false,error:'history conflict'});
 f.queue.accept(base,'a',{text:'b'});f.queue.accept(base,'b',{text:'c'});
 await f.step();assert.equal(f.saved().length,2);
 fail=false;await f.step();await f.step();
 assert.equal(f.saved().length,0);assert.equal(f.notices.at(-1)[3],'history conflict');
});
test('restart drains persisted jobs',async()=>{
 const f=fixture(async job=>({ok:true,entry:job.entry}),[{expected:'a',entry:{...base,contentId:'b',board:{text:'b'}}}]);
 assert.equal(f.queue.pending('a').contentId,'b');f.queue.kick();await f.step();assert.deepEqual(f.saved(),[]);
});
