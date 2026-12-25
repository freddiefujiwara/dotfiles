import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {openSyntheticWitnessAuthority} from '../prototype/whiteboard/durable-witness-authority.mjs';
import {createWitnessClient,witnessKeyId} from '../prototype/whiteboard/production-witness.mjs';
const id=n=>n.toString(16).padStart(64,'0'),uuid=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const identity={scope:id(1),generation:id(2),owner:uuid(3),hostDigest:id(4),writerDirectoryDigest:id(5),proofDigest:id(6)};
const genesis={seq:0,digest:id(7)},one={seq:1,digest:id(8)},two={seq:2,digest:id(9)},other={seq:1,digest:id(10)};
const expected=(previous,checkpoint,n)=>({...identity,previous,checkpoint,opId:uuid(n)});
const first=expected(genesis,one,11),second=expected(one,two,12),conflict=expected(genesis,other,13);
const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),keyId=witnessKeyId(jwk),clientToken='synthetic-independent-authority-0123456789';
const now=1800000000000,mode='synthetic-witness-authority';
async function fixture(t){
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-witness-authority-'));const opens=[];
 const options={mode,directory,identity,genesis,anchor:genesis,initialize:true,privateKey:kp.privateKey,keyId,clientToken,now:()=>now};
 async function open(extra={}){const w=await openSyntheticWitnessAuthority({...options,...extra});opens.push(w);return w;}
 const client=w=>createWitnessClient({endpoint:w.endpoint,mode:'synthetic-witness',jwk,keyId,clientToken,now:()=>now});
 t.after(async()=>{for(const w of opens.reverse())await w.close();fs.rmSync(directory,{recursive:true,force:true});});
 return {directory,open,client,raw:()=>fs.readFileSync(path.join(directory,'authority.json')),status:w=>w.status()};
}
test('durable current CAS, old accepted row projection, exact duplicate, restart and no state mutation on read',async t=>{
 const f=await fixture(t),w=await f.open(),c=f.client(w);
 assert.deepEqual((await c('checkpoint-read',{...identity,checkpoint:genesis})).checkpoint,genesis);
 const a=await c('commit',first);assert.equal(a.verified,true);assert.equal(a.activationAllowed,false);
 assert.deepEqual(w.status(),{checkpoint:one,rows:1,stopped:false});
 const raw1=f.raw();assert.equal((await c('commit',first)).verified,true);assert.deepEqual(f.raw(),raw1);
 await assert.rejects(c('commit',conflict));await assert.rejects(c('projection',second));
 await c('commit',second);const raw2=f.raw();
 await assert.rejects(c('commit',first));await assert.rejects(c('checkpoint-read',{...identity,checkpoint:one}));
 assert.deepEqual((await c('projection',first,{nonce:id(99),issuedAt:now})).checkpoint,one);
 assert.deepEqual((await c('projection',second)).checkpoint,two);
 await assert.rejects(c('projection',{...first,opId:uuid(14)}));
 await assert.rejects(c('projection',{...first,checkpoint:other}));
 await assert.rejects(c('projection',{...first,hostDigest:id(99)}));
 assert.deepEqual(f.raw(),raw2);
 await assert.rejects(f.open({initialize:false,anchor:two}),/EEXIST/);
 await w.close();const r=await f.open({initialize:false,anchor:two}),d=f.client(r);
 assert.deepEqual(r.status(),{checkpoint:two,rows:2,stopped:false});assert.equal((await d('projection',first)).verified,true);
 await r.close();
 const otherKey=generateKeyPairSync('rsa',{modulusLength:2048});
 await assert.rejects(f.open({initialize:false,anchor:two,privateKey:otherKey.privateKey,keyId:witnessKeyId(otherKey.publicKey.export({format:'jwk'}))}),/rollback or invalid chain/);
 fs.writeFileSync(path.join(f.directory,'authority.json'),raw1,{mode:0o600});
 await assert.rejects(f.open({initialize:false,anchor:two}),/rollback/);
});
test('two competing compare-and-swaps accept exactly one operation',async t=>{
 const f=await fixture(t),w=await f.open(),c=f.client(w);
 const settled=await Promise.allSettled([c('commit',first),c('commit',conflict)]);
 assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(w.status().rows,1);const winner=settled[0].status==='fulfilled'?first:conflict,loser=winner===first?conflict:first;
 assert.deepEqual(w.status().checkpoint,winner.checkpoint);assert.equal((await c('projection',winner)).verified,true);
 await assert.rejects(c('projection',loser));await assert.rejects(c('commit',{...winner,opId:uuid(19)}));
});
for(const phase of ['beforeRename','afterRename','afterSync'])test('ambiguous persistence '+phase+' never signs until reviewed restart',async t=>{
 const f=await fixture(t);let armed=false;
 const w=await f.open({fault:p=>{if(armed&&p===phase)throw Error('synthetic disk interruption');}}),c=f.client(w);
 armed=true;await assert.rejects(c('commit',first));assert.equal(w.status().stopped,true);
 await assert.rejects(c('checkpoint-read',{...identity,checkpoint:genesis}));await assert.rejects(c('projection',first));await w.close();
 const r=await f.open({initialize:false,anchor:genesis}),d=f.client(r);
 assert.equal(r.status().rows,phase==='beforeRename'?0:1);assert.equal((await d('commit',first)).verified,true);
 assert.equal((await d('projection',first)).verified,true);assert.equal(r.status().rows,1);
});
test('strict configuration, canonical request, authentication and chain corruption fail closed',async t=>{
 const f=await fixture(t);
 for(const options of [{mode:'production'},{identity:null},{genesis:one},{anchor:null},{privateKey:kp.publicKey},{clientToken:'short'},{keyId:id(77)},{initialize:false}])await assert.rejects(f.open(options));
 const w=await f.open(),c=f.client(w),post=(body,patch={})=>fetch(w.endpoint,{method:'POST',headers:{Authorization:'Bearer '+clientToken},body:JSON.stringify(body),...patch});
 const request={action:'attest_commit',nonce:id(99),issuedAt:now,...first};
 for(const b of [{...request,action:'approve'},{...request,nonce:'bad'},{...request,issuedAt:now+1},{...request,issuedAt:now-60000},{...request,owner:uuid(99)},{...request,extra:true}])assert.equal((await post(b)).ok,false);
 assert.equal((await post(request,{headers:{Authorization:'Bearer wrong'}})).status,403);
 assert.equal((await post(request,{headers:{}})).status,403);
 assert.equal((await post(request,{body:'{'})).status,400);
 assert.equal((await post(request,{body:' '+JSON.stringify(request)})).status,400);
 assert.equal((await post(request,{body:'x'.repeat(36000)})).status,413);
 assert.equal((await fetch(w.endpoint)).status,403);assert.equal(w.status().rows,0);
 await c('commit',first);await w.close();
 const file=path.join(f.directory,'authority.json'),packet=JSON.parse(f.raw());
 packet.data.rows[0].previous=other;packet.digest=createHash('sha256').update(JSON.stringify(packet.data)).digest('hex');
 fs.writeFileSync(file,JSON.stringify(packet),{mode:0o600});
 await assert.rejects(f.open({initialize:false}),/rollback or invalid chain/);
});

test('authority refuses unsafe directories and non-regular manifest without repair',async t=>{
 const f=await fixture(t),file=path.join(f.directory,'authority.json');
 await assert.rejects(f.open({directory:path.dirname(f.directory)}),/private independent/);
 fs.chmodSync(f.directory,0o755);await assert.rejects(f.open(),/private independent/);fs.chmodSync(f.directory,0o700);
 fs.symlinkSync(path.join(f.directory,'missing'),file);
 await assert.rejects(f.open(),/already initialized or invalid/);
 assert.equal(fs.lstatSync(file).isSymbolicLink(),true);fs.unlinkSync(file);
 const w=await f.open();await w.close();fs.chmodSync(file,0o644);
 await assert.rejects(f.open({initialize:false}),/already initialized or invalid/);
});

test('manifest signature and independent replay validation both required even for signed malformed state',async t=>{
 const f=await fixture(t),w=await f.open(),c=f.client(w);await c('commit',first);await c('commit',second);await w.close();
 const file=path.join(f.directory,'authority.json'),valid=JSON.parse(f.raw());
 const write=packet=>fs.writeFileSync(file,JSON.stringify(packet),{mode:0o600});
 for(const signature of [null,'bad!','AB',Buffer.alloc(256).toString('base64url')]){
  write({...valid,signature});await assert.rejects(f.open({initialize:false,anchor:two}),/rollback or invalid chain/);
 }
 const resign=data=>{const digest=createHash('sha256').update(JSON.stringify(data)).digest('hex');return {data,digest,signature:sign('sha256',Buffer.from('whiteboard-synthetic-authority-manifest-v1\n'+digest),kp.privateKey).toString('base64url')};};
 for(const mutate of [
  d=>d.rows[0].previous=other,
  d=>d.rows[1].opId=d.rows[0].opId,
  d=>d.rows[1].checkpoint={seq:3,digest:two.digest},
  d=>d.rows[0].extra=true,
  d=>d.rows=null,
  d=>d.genesis=one,
  d=>d.identity.owner=uuid(99),
  d=>d.keyId=id(99)
 ]){
  const data=structuredClone(valid.data);mutate(data);write(resign(data));
  await assert.rejects(f.open({initialize:false,anchor:two}),/rollback or invalid chain/);
 }
 write(valid);const r=await f.open({initialize:false,anchor:two});assert.equal(r.status().rows,2);
});
