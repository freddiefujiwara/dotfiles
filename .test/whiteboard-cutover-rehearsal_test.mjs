import test from 'node:test';
import assert from 'node:assert/strict';
import {validCutoverProofConfig,verifyCutoverRehearsal,cutoverDirectoryDigest} from '../prototype/whiteboard/cutover-rehearsal-admission.mjs';
const id=n=>n.toString(16).padStart(64,'0'),generation=id(1),expectedOwner='00000000-0000-4000-8000-000000000001';
const flags=['privateStorage','separateStorage','separateKey','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts'];
const q={inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0};
const proof={expectedOwner,proofDigest:id(2),legacyCaptureDigest:id(3),genesisDigest:id(4),legacyRevisionBase:1000,writerDirectoryDigest:cutoverDirectoryDigest(generation,expectedOwner,'/synthetic/whiteboard-unified-cutover-rehearsal-fixture')};
const checkpoint={generation,owner:expectedOwner,seq:0,digest:proof.genesisDigest};
const response={ok:true,mode:'staging-cutover-rehearsal',activationAllowed:false,phase:'fenced',generation,claimedOwner:expectedOwner,...proof,...Object.fromEntries(flags.map(k=>[k,true])),queues:q,externalCheckpoint:checkpoint,distributorCheckpoint:checkpoint};
const verify=(r=response,p=proof,phase='fenced',gen=generation)=>verifyCutoverRehearsal({response:r,generation:gen,proof:p,phase});
test('exact fenced/active proof and checkpoint, directory digest differs across owner or path',()=>{
 assert.equal(validCutoverProofConfig(proof),true);assert.deepEqual(verify(),{phase:'fenced',generation,owner:expectedOwner,genesisDigest:proof.genesisDigest});
 assert.equal(verify({...response,phase:'active'},proof,'active').phase,'active');
 assert.notEqual(proof.writerDirectoryDigest,cutoverDirectoryDigest(generation,expectedOwner,'/synthetic/other'));
 assert.notEqual(proof.writerDirectoryDigest,cutoverDirectoryDigest(generation,'00000000-0000-4000-8000-000000000002','/synthetic/whiteboard-unified-cutover-rehearsal-fixture'));
});
test('strict proof config and all management fields reject stale, incomplete or production assertions',()=>{
 for(const patch of [null,{expectedOwner:'wrong'},{proofDigest:'wrong'},{legacyCaptureDigest:'wrong'},{genesisDigest:'wrong'},{legacyRevisionBase:0},{legacyRevisionBase:9999999999999},{legacyRevisionBase:1.2},{writerDirectoryDigest:'wrong'},{extra:true}]){
  const p=patch===null?null:{...proof,...patch};assert.equal(validCutoverProofConfig(p),false);assert.throws(()=>verify(response,p),/proof refused/);
 }
 assert.throws(()=>verify(response,proof,'prepared'),/proof refused/);
 assert.throws(()=>verify(response,proof,'fenced','wrong'),/proof refused/);
 for(const patch of [null,{ok:false},{mode:'production'},{mode:'staging-isolated'},{activationAllowed:true},{phase:'prepared'},{generation:id(9)},{expectedOwner:'wrong'},{claimedOwner:null},{proofDigest:id(9)},{legacyCaptureDigest:id(9)},{genesisDigest:id(9)},{legacyRevisionBase:1001},{writerDirectoryDigest:id(9)},{extra:true},...flags.map(k=>({[k]:false})),{queues:null},{queues:{...q,extra:0}},...Object.keys(q).map(k=>({queues:{...q,[k]:1}}))]){
  const r=patch===null?null:{...response,...patch};assert.throws(()=>verify(r),/proof refused/);
 }
 for(const field of ['externalCheckpoint','distributorCheckpoint'])for(const patch of [null,{generation:id(9)},{owner:'wrong'},{seq:1},{digest:id(9)},{extra:true}])
  assert.throws(()=>verify({...response,[field]:patch===null?null:{...checkpoint,...patch}}),/checkpoint refused/);
});

test('two-system proof cannot downgrade, mix checkpoint or swap scope',()=>{
 const policy='two-system-async',scope=id(55),p={...proof,policy,scope};
 const {externalCheckpoint,...base}=response,r={...base,policy,scope,gasCheckpoint:externalCheckpoint};
 assert.equal(validCutoverProofConfig(p),true);assert.equal(verify(r,p).genesisDigest,proof.genesisDigest);
 assert.equal(validCutoverProofConfig({...p,scope:'wrong'}),false);
 for(const mismatch of [{...r,scope:id(20)},{...r,policy:'wrong'},{...r,externalCheckpoint},{...r,gasCheckpoint:null},{...r,distributorCheckpoint:null}])assert.throws(()=>verify(mismatch,p));
 assert.throws(()=>verify(r,proof));assert.throws(()=>verify(response,p));
});

test('production target proof pins the exact deployment and project without accepting stage assertions',()=>{
 const p={...proof,policy:'two-system-async',scope:id(51),scriptId:'synthetic-stage',deploymentId:'synthetic-deployment'};
 const {externalCheckpoint,...base}=response,r={...base,mode:'production-two-system',policy:p.policy,scope:p.scope,scriptId:p.scriptId,deploymentId:p.deploymentId,gasCheckpoint:externalCheckpoint};
 assert.equal(validCutoverProofConfig(p),true);assert.equal(verify(r,p).genesisDigest,proof.genesisDigest);
 for(const bad of [{...p,scriptId:'bad'},{...p,deploymentId:'bad'}])assert.equal(validCutoverProofConfig(bad),false);
 for(const bad of [{...r,scriptId:'other-script'},{...r,deploymentId:'other-deployment'},{...r,mode:'staging-cutover-rehearsal'}])assert.throws(()=>verify(bad,p));
 const {scriptId,deploymentId,...ordinary}=p;assert.throws(()=>verify(r,ordinary));
});
