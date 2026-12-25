// Synthetic cutover admission contract only. The real production mode is
// not enabled. The management response is independently fenced by the GAS
// operator; the client never supplies the legacy completion booleans.
import {createHash} from 'node:crypto';
const ID=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const OWNER=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const targetId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{8,256}$/.test(x);
const productionFields=['scriptId','deploymentId'];
const productionProof=p=>p?.policy==='two-system-async'&&productionFields.every(k=>targetId(p[k]));
const rev=x=>Number.isSafeInteger(x)&&x>0&&x<9999999999999;
const configFields=['expectedOwner','proofDigest','legacyCaptureDigest','genesisDigest','legacyRevisionBase','writerDirectoryDigest'];
const flags=['privateStorage','separateStorage','separateKey','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts'];
const queues=['inFlight','legacyOutbox','gasPending','deviceDrafts','unifiedPending'];
const checkpointFields=['generation','owner','seq','digest'];
const responseFields=['ok','mode','activationAllowed','phase','generation','expectedOwner','claimedOwner','legacyCaptureDigest','genesisDigest','legacyRevisionBase','proofDigest','writerDirectoryDigest',...flags,'queues','externalCheckpoint','distributorCheckpoint'];

export function validCutoverProofConfig(p){
 return Boolean((exact(p,configFields)||(p?.policy==='two-system-async'&&ID(p.scope)&&(exact(p,[...configFields,'policy','scope'])||(productionProof(p)&&exact(p,[...configFields,'policy','scope',...productionFields])))))&&OWNER(p.expectedOwner)&&ID(p.proofDigest)&&ID(p.legacyCaptureDigest)&&ID(p.genesisDigest)&&ID(p.writerDirectoryDigest)&&rev(p.legacyRevisionBase));
}
export const cutoverDirectoryDigest=(generation,owner,directory)=>createHash('sha256').update(JSON.stringify({generation,owner,directory})).digest('hex');
export function verifyCutoverRehearsal({response:r,generation,proof:p,phase}){
 const two=p?.policy==='two-system-async';
 const production=productionProof(p),fields=two?[...responseFields.filter(k=>k!=='externalCheckpoint'),'policy','scope','gasCheckpoint',...(production?productionFields:[])]:responseFields;
 if(!validCutoverProofConfig(p)||!ID(generation)||!['fenced','active'].includes(phase)||
   !exact(r,fields)||(two&&(r.policy!==p.policy||r.scope!==p.scope))||(production&&!productionFields.every(k=>r[k]===p[k]))||r.ok!==true||r.mode!==(production?'production-two-system':'staging-cutover-rehearsal')||r.activationAllowed!==false||r.phase!==phase||
   r.generation!==generation||r.expectedOwner!==p.expectedOwner||r.claimedOwner!==p.expectedOwner||
   r.proofDigest!==p.proofDigest||r.legacyCaptureDigest!==p.legacyCaptureDigest||r.genesisDigest!==p.genesisDigest||r.legacyRevisionBase!==p.legacyRevisionBase||r.writerDirectoryDigest!==p.writerDirectoryDigest||
   !flags.every(k=>r[k]===true)||!exact(r.queues,queues)||!queues.every(k=>r.queues[k]===0))throw Error('cutover rehearsal proof refused');
 const checkpoint={generation,owner:p.expectedOwner,seq:0,digest:p.genesisDigest};
 const matches=x=>exact(x,checkpointFields)&&checkpointFields.every(k=>x[k]===checkpoint[k]);
 if(!matches(two?r.gasCheckpoint:r.externalCheckpoint)||!matches(r.distributorCheckpoint))throw Error('cutover rehearsal checkpoint refused');
 return {phase,generation,owner:p.expectedOwner,genesisDigest:p.genesisDigest};
}
