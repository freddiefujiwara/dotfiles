import test from 'node:test';
import assert from 'node:assert/strict';
import {transportMode} from '../.bin/whiteboard-transport-contract.mjs';
const scope='a'.repeat(64),gen='b'.repeat(64);
test('explicit stable scope and exact mode generation schema, never guess missing scope',()=>{
 assert.deepEqual(transportMode('legacy',scope),{ok:false,error:'transport mode unavailable'});
 assert.deepEqual(transportMode('frozen',scope),{ok:true,mode:'frozen',generation:null,scope});
 assert.deepEqual(transportMode('unified',scope,gen),{ok:true,mode:'unified',generation:gen,scope});
 assert.deepEqual(transportMode('legacy',null),{ok:false,error:'transport scope unavailable'});
 for(const [mode,g] of [['legacy',null],['legacy',gen],['frozen',gen],['unified',null],['other',null]])assert.equal(transportMode(mode,scope,g).ok,false);
});
