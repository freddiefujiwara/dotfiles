import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {witnessKeyId,verifyWitness,createWitnessClient} from '../prototype/whiteboard/production-witness.mjs';
const id=n=>n.toString(16).padStart(64,'0'),owner='00000000-0000-4000-8000-000000000001',opId='00000000-0000-4000-8000-000000000002';
const pairs=generateKeyPairSync('rsa',{modulusLength:2048}),other=generateKeyPairSync('rsa',{modulusLength:2048});
const publicJwk=pairs.publicKey.export({format:'jwk'}),jwk={kty:'RSA',n:publicJwk.n,e:publicJwk.e},keyId=witnessKeyId(jwk);
const identity={scope:id(1),generation:id(2),owner,hostDigest:id(3),writerDirectoryDigest:id(4),proofDigest:id(5)};
const expected={...identity,phase:'fenced',legacyCaptureDigest:id(6),genesisDigest:id(7),legacyRevisionBase:1000,checkpoint:{seq:0,digest:id(7)}};
const committed={...identity,previous:{seq:0,digest:id(7)},checkpoint:{seq:1,digest:id(8)},opId};
const flags=Object.fromEntries(['legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts','exclusiveOwner','independentHighWater'].map(k=>[k,true]));
const queues={inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0};
const now=1800000000000,challenge={nonce:id(9),issuedAt:now};
const header={alg:'RS256',typ:'whiteboard-witness+jws',kid:keyId};
const payload=(purpose='cutover-admission',e=expected,c=challenge)=>({version:1,purpose,audience:'whiteboard-production',nonce:c.nonce,iat:now,exp:now+30000,...e,...(purpose==='cutover-admission'?{...flags,queues}:{})});
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
function compact(p=payload(),h=header,k=pairs.privateKey){const message=b64(h)+'.'+b64(p);return message+'.'+sign('sha256',Buffer.from(message),k).toString('base64url');}
const verify=(attestation=compact(),patch={})=>verifyWitness({attestation,jwk,keyId,purpose:'cutover-admission',expected,challenge,now,...patch});
test('real RS256 signature, immutable bound fields, semantic checkpoint order, no activation',()=>{
 assert.deepEqual(verify(),{verified:true,activationAllowed:false,purpose:'cutover-admission',checkpoint:expected.checkpoint});
 assert.equal(verify(compact({...payload(),checkpoint:{digest:id(7),seq:0}})).verified,true);
 const active={...expected,phase:'active',checkpoint:{seq:3,digest:id(10)}};
 assert.equal(verify(compact(payload('cutover-admission',active)),{expected:active}).verified,true);
 const result=verify(compact(payload('commit',committed)),{purpose:'commit',expected:committed});assert.equal(result.verified,true);assert.equal(result.activationAllowed,false);assert.deepEqual(result.checkpoint,committed.checkpoint);
});
test('reject untrusted keys, noncanonical encoding/header and bad signatures',()=>{
 for(const p of [null,{...jwk,kty:'EC'},{...jwk,e:'AA'},{...jwk,n:'!!'},{...jwk,n:'AA'},{...jwk,n:'A'.repeat(701)},{...jwk,n:'AB'},{...jwk,extra:true}])assert.throws(()=>witnessKeyId(p));
 const weak=generateKeyPairSync('rsa',{modulusLength:1024}).publicKey.export({format:'jwk'});assert.throws(()=>witnessKeyId(weak));
 for(const a of [null,'a'.repeat(12001),'abc.def','abc.def.ghi',compact(payload(),{...header,alg:'none'}),compact(payload(),{...header,typ:'wrong'}),compact(payload(),{...header,kid:id(22)}),compact(payload(),{...header,extra:true}),compact(payload(),header,other.privateKey),compact().replace(/[^.]+$/,'AA')])
  assert.throws(()=>verify(a));
 assert.throws(()=>verify(compact(),{keyId:id(20)}),/contract refused/);
 const message=Buffer.from(' '+JSON.stringify(header)).toString('base64url')+'.'+b64(payload());
 assert.throws(()=>verify(message+'.'+sign('sha256',Buffer.from(message),pairs.privateKey).toString('base64url')),/noncanonical/);
 const duplicated=JSON.stringify(payload()).replace('"version":1','"version":2,"version":1'),raw=b64(header)+'.'+Buffer.from(duplicated).toString('base64url');
 assert.throws(()=>verify(raw+'.'+sign('sha256',Buffer.from(raw),pairs.privateKey).toString('base64url')),/noncanonical/);
});
test('reject expired, replayed, wrong identity/host/directory, missing evidence, changed checkpoint and commit CAS',()=>{
 const patches=[{version:2},{purpose:'commit'},{audience:'wrong'},{nonce:id(21)},{iat:-1},{exp:now},{exp:now+60001},{iat:now-5001},{iat:now+5001},{iat:now+1000,exp:now+1000},{phase:'active'},{scope:id(21)},{generation:id(21)},{owner:opId},{hostDigest:id(21)},{writerDirectoryDigest:id(21)},{proofDigest:id(21)},{legacyCaptureDigest:id(21)},{genesisDigest:id(21)},{legacyRevisionBase:1001},{checkpoint:{seq:1,digest:id(7)}},{checkpoint:{seq:0,digest:id(21)}},{checkpoint:{seq:0,digest:id(7),extra:true}},...Object.keys(flags).map(k=>({[k]:false})),...Object.keys(queues).map(k=>({queues:{...queues,[k]:1}})),{queues:null},{extra:true}];
 for(const patch of patches)assert.throws(()=>verify(compact({...payload(),...patch})),/assertion refused/);
 for(const c of [null,{...challenge,issuedAt:now+1},{...challenge,issuedAt:now-60000},{...challenge,nonce:'wrong'},{...challenge,extra:true}])assert.throws(()=>verify(compact(),{challenge:c}),/assertion refused/);
 for(const e of [null,{...expected,scope:'wrong'},{...expected,owner:'wrong'},{...expected,phase:'prepared'},{...expected,legacyRevisionBase:0},{...expected,checkpoint:{seq:0,digest:id(21)}},{...expected,phase:'active',checkpoint:{seq:0,digest:id(21)}}])assert.throws(()=>verify(compact(),{expected:e}),/contract refused/);
 for(const e of [{...committed,checkpoint:{seq:2,digest:id(8)}},{...committed,checkpoint:{seq:1,digest:id(7)}},{...committed,opId:'wrong'}])assert.throws(()=>verify(compact(payload('commit',committed)),{purpose:'commit',expected:e}),/contract refused/);
});
test('real loopback witness challenge, independently held checkpoint, exact ambiguous commit retry and bounded errors',async t=>{
 let high=expected.checkpoint,accepted=null,lose=false,responseOverride=null,seen=[];
 const clientToken='synthetic-private-witness-client'.repeat(2);
 const server=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;
  assert.equal(req.headers.authorization,'Bearer '+clientToken);const b=JSON.parse(raw);seen.push(b);
  if(responseOverride){responseOverride(res);return;}
  const c={nonce:b.nonce,issuedAt:b.issuedAt};assert.equal(c.issuedAt,now);let p;
  if(b.action==='attest_cutover'){
   // This independent fixture has its own expected proof/head; it never signs
   // a caller-supplied flag or blindly echoes arbitrary checkpoint.
   assert.equal(b.scope,expected.scope);assert.deepEqual(b.checkpoint,high);p=payload('cutover-admission',expected,c);
  }else{
   assert.equal(b.action,'attest_commit');assert.equal(b.opId,opId);
   if(!accepted){assert.deepEqual(b.previous,high);accepted=committed;high=committed.checkpoint;}
   else assert.deepEqual(b.checkpoint,accepted.checkpoint);
   p=payload('commit',accepted,c);
  }
  if(lose){lose=false;res.destroy();return;}
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({ok:true,attestation:compact(p)}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
 const endpoint='http://127.0.0.1:'+server.address().port,opt={endpoint,jwk,keyId,clientToken,mode:'synthetic-witness',now:()=>now};
 const client=createWitnessClient(opt);
 const first=await client('cutover-admission',expected,challenge);assert.equal(first.verified,true);assert.equal(first.activationAllowed,false);assert.equal(verify(first.attestation).verified,true);
 assert.equal(seen[0].nonce,challenge.nonce);assert.equal(Object.hasOwn(seen[0],'legacyWriterStopped'),false);
 lose=true;await assert.rejects(client('commit',committed));assert.deepEqual(high,committed.checkpoint);
 const retry=await client('commit',committed);assert.equal(retry.verified,true);assert.deepEqual(retry.checkpoint,committed.checkpoint);assert.notEqual(seen[1].nonce,seen[2].nonce);
 await assert.rejects(client('commit',{...committed,opId:'wrong'}),/expected state refused/);
 await assert.rejects(client('commit',committed,{nonce:'wrong',issuedAt:now}),/challenge refused/);
 responseOverride=res=>res.writeHead(204).end();await assert.rejects(client('commit',committed),/response missing/);
 const broken=createWitnessClient({...opt,fetch:async()=>new Response(new ReadableStream({start(c){c.error(Error('broken witness stream'));}}))});await assert.rejects(broken('commit',committed),/broken witness stream/);
 responseOverride=res=>res.writeHead(503).end();await assert.rejects(client('commit',committed),/transport unavailable/);
 responseOverride=res=>res.writeHead(200).end('x'.repeat(36000));await assert.rejects(client('commit',committed),/response too large/);
 responseOverride=res=>res.writeHead(200).end(JSON.stringify({ok:false}));await assert.rejects(client('commit',committed),/response refused/);
 for(const patch of [{mode:'production-witness'},{mode:'production-witness',endpoint:'https://127.0.0.1/witness'},{mode:'production-witness',endpoint:'https://localhost/witness'},{mode:'production-witness',endpoint:'https://[::1]/witness'},{endpoint:'http://example.invalid'},{endpoint:'http://127.0.0.1/?secret=x'},{endpoint:'http://user@127.0.0.1'},{clientToken:'short'},{keyId:id(77)}])assert.throws(()=>createWitnessClient({...opt,...patch}),/configuration refused/);
 // Construct but never invoke a future HTTPS client; endpoint trust still
 // needs independent operator verification, not just a non-loopback hostname.
 assert.equal(typeof createWitnessClient({...opt,mode:'production-witness',endpoint:'https://witness.example.invalid/attest'}),'function');
});
