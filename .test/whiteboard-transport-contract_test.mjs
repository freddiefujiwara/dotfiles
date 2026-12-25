import test from 'node:test';
import assert from 'node:assert/strict';
import {transportMode,createLegacyWriteFence} from '../.bin/whiteboard-transport-contract.mjs';
const scope='a'.repeat(64),gen='b'.repeat(64);
test('explicit stable scope and exact mode generation schema, never guess missing scope',()=>{
 assert.deepEqual(transportMode('legacy',scope),{ok:true,mode:'legacy',generation:null,scope});
 assert.deepEqual(transportMode('frozen',scope),{ok:true,mode:'frozen',generation:null,scope});
 assert.deepEqual(transportMode('unified',scope,gen),{ok:true,mode:'unified',generation:gen,scope});
 assert.deepEqual(transportMode('legacy',null),{ok:false,error:'transport scope unavailable'});
 for(const [mode,g] of [['legacy',gen],['frozen',gen],['unified',null],['other',null]])assert.equal(transportMode(mode,scope,g).ok,false);
});
test('legacy writer is latched on explicit freeze, any marker, or unreadable marker, absent marker preserves legacy',()=>{
 let status='ENOENT',reads=0;
 const fence=createLegacyWriteFence({marker:'/synthetic/fence',lstat:()=>{reads++;if(status)throw Object.assign(Error(),{code:status});}});
 assert.equal(fence(),false);status=null;assert.equal(fence(),true);status='ENOENT';assert.equal(fence(),true);assert.equal(reads,2);
 assert.equal(createLegacyWriteFence({configured:'0',marker:'unused',lstat:()=>assert.fail()})(),true);
 assert.equal(createLegacyWriteFence({marker:'x',lstat:()=>{throw Object.assign(Error(),{code:'EACCES'});}})(),true);
});
