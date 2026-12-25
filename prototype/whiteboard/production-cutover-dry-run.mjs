// Synthetic operator rehearsal only: pure diagnostics, never permission to start a writer.
// No network, filesystem reads/writes, credentials, runtime imports, or legacy mutation.
import {createHash} from 'node:crypto';
import path from 'node:path';
import {prepareUnifiedMigration} from './prepare-unified-migration.mjs';
import {createJournalModel,latestId} from './unified-journal.mjs';

export function normalizeCutoverBoard(s) {
  if (!s || s.demo !== true || s.schema !== 1 || !Array.isArray(s.objects) || s.objects.length > 50) throw Error('invalid board');
  const orientation = s.orientation;
  if (orientation !== undefined && orientation !== 'landscape' && orientation !== 'portrait') throw Error('invalid orientation');
  const seen = new Set();
  return { schema: 1, demo: true, ...(orientation === undefined ? {} : { orientation }), objects: s.objects.map(o => {
    if (!o || typeof o.id !== 'string' || !/^[\w-]{1,40}$/.test(o.id) || seen.has(o.id) || !['rect','text','line','image'].includes(o.type)) throw Error('invalid object');
    seen.add(o.id);
    const { id, type, x, y, w, h, color = '#214267', text = '', src } = o;
    if ([x,y,w,h].some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1800) || w <= 0 || h <= 0 || !/^#[0-9a-f]{6}$/i.test(color) || typeof text !== 'string' || text.length > 200) throw Error('invalid geometry');
    if (type === 'image' && (typeof src !== 'string' || src.length > 120000 || !/^data:image\/(png|jpeg|webp);base64,[0-9A-Za-z+/]+=*$/.test(src))) throw Error('invalid image');
    return { id, type, x, y, w, h, color, text, ...(type === 'image' ? { src } : {}) };
  }) };
}
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const id=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const label=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{8,128}$/.test(x);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export class CutoverRehearsalError extends Error{}
const reject=code=>{throw new CutoverRehearsalError(code);};
const checkMode=x=>{if(x!=='synthetic-dry-run')reject('synthetic rehearsal required');};
const model=createJournalModel(normalizeCutoverBoard);
const initLimit=220000,gasLimit=8*1024*1024,localLimit=32*1024*1024,maxLegacyRev=9999999999999;

function inspect(snapshot){
 const bootstrap=prepareUnifiedMigration(snapshot,normalizeCutoverBoard), result=model.initialize(bootstrap);
 if(!result.ok||!model.verify(result.envelope))reject('invalid canonical genesis');
 const genesis=result.envelope;
 const gasManifest={schema:1,genesisDigest:genesis.digest,ledger:{confirmed:genesis,revision:0,pending:[]},projected:[]};
 const localData={genesis,head:genesis,journal:[],ackedSeq:0};
 // Exact genesis storage shapes; representative 64-character key only, never actual credentials.
 const sampleRequest={action:'journal_init',generation:bootstrap.generation,key:'x'.repeat(64),owner:'00000000-0000-0000-0000-000000000000',snapshot:bootstrap};
 const initRequestChars=JSON.stringify(sampleRequest).length,gasManifestChars=JSON.stringify(gasManifest).length,
  localManifestBytes=Buffer.byteLength(JSON.stringify({data:localData,digest:hash(localData)}));
 const legacyRevisionBase=Math.max(1,Number(snapshot.raw?.rev??0),...bootstrap.records.map(r=>r.order));
 const size={initRequestChars,gasManifestChars,localManifestBytes,initLimit,gasLimit,localLimit,
  bootstrapRoute:initRequestChars>initLimit?'private-file-or-chunk-seal-required':'direct-request-size-estimate',
  storageFits:gasManifestChars<=gasLimit&&localManifestBytes<=localLimit};
 return {bootstrap,genesis,report:{activationAllowed:false,mode:'synthetic-dry-run',generation:bootstrap.generation,
  captureDigest:hash(snapshot),genesisDigest:genesis.digest,seq:0,latestId:latestId(genesis),legacyRevisionBase,compatibilityRevisionAvailable:legacyRevisionBase<maxLegacyRev,
  records:genesis.state.records.map(({id,contentId,version,order,inserted})=>({id,contentId,version,order,inserted})),
  tombstoneCount:genesis.state.tombstones.length,size}};
}

export function previewCutover(input={}){
 checkMode(input?.mode);if(!exact(input,['mode','snapshot']))reject('invalid preview input');
 return inspect(input.snapshot).report;
}
const targetFields=['generation','owner','scriptId','deploymentId','legacyDirectory','directory','legacyStorageIds','folderId','legacyKeyFingerprints','journalKeyFingerprint','configMode','directoryMode'];
const fenceFields=['phase','generation','owner','scriptId','deploymentId','claimedOwner','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','legacyInFlight','legacyHistoryOutbox','legacyFallbackPending','legacyClientDrafts','unifiedPending'];
const checkpointFields=['generation','owner','seq','digest'];
const anchorFields=['generation','owner','scriptId','deploymentId','captureDigest','seq','digest'];
const absolute=p=>typeof p==='string'&&path.isAbsolute(p)&&path.normalize(p)===p&&p!==path.parse(p).root&&!p.includes('\0')&&!p.endsWith(path.sep);
const separate=(a,b)=>a!==b&&!a.startsWith(b+path.sep)&&!b.startsWith(a+path.sep);
const uniqueList=(a,validate)=>Array.isArray(a)&&a.length>0&&a.every(validate)&&new Set(a).size===a.length;

export function verifyCutover(input={}){
 checkMode(input?.mode);const two=input.policy==='two-system-async';
 if(!exact(input,['mode','snapshot','repeatedSnapshot','target','fence','anchor',...(two?['policy','gasCheckpoint']:['externalCheckpoint']),'distributorCheckpoint']))reject('invalid proof input');
 const {snapshot,repeatedSnapshot,target,fence,anchor,externalCheckpoint,gasCheckpoint,distributorCheckpoint}=input;
 const first=inspect(snapshot),second=inspect(repeatedSnapshot);
 if(first.report.captureDigest!==second.report.captureDigest||!same(first.genesis,second.genesis))reject('legacy captures differ');
 const g=first.report.generation;
 if(!exact(target,targetFields)||target.generation!==g||!uuid(target.owner)||!label(target.scriptId)||!label(target.deploymentId)||
   !absolute(target.legacyDirectory)||!absolute(target.directory)||!separate(target.legacyDirectory,target.directory)||
   !path.basename(target.directory).startsWith('whiteboard-unified-')||target.configMode!=='0600'||target.directoryMode!=='0700'||
   !uniqueList(target.legacyStorageIds,label)||!label(target.folderId)||target.legacyStorageIds.includes(target.folderId)||
   !uniqueList(target.legacyKeyFingerprints,id)||!id(target.journalKeyFingerprint)||target.legacyKeyFingerprints.includes(target.journalKeyFingerprint))reject('invalid or overlapping synthetic target');
 if(!exact(fence,fenceFields)||fence.phase!=='fenced'||fence.generation!==g||fence.owner!==target.owner||
   fence.scriptId!==target.scriptId||fence.deploymentId!==target.deploymentId||fence.claimedOwner!==target.owner||fence.legacyIngressClosed!==true||fence.legacyWriterStopped!==true||fence.mutationFenceInstalled!==true||
   ['legacyInFlight','legacyHistoryOutbox','legacyFallbackPending','legacyClientDrafts','unifiedPending'].some(k=>fence[k]!==0))reject('legacy writer or pending state not fenced');
 if(!exact(anchor,anchorFields)||anchor.generation!==g||anchor.owner!==target.owner||anchor.scriptId!==target.scriptId||
   anchor.deploymentId!==target.deploymentId||anchor.captureDigest!==first.report.captureDigest||anchor.seq!==0||anchor.digest!==first.report.genesisDigest)reject('synthetic checkpoint mismatch');
 const checkpoint={generation:g,owner:target.owner,seq:0,digest:first.report.genesisDigest};
 const matches=x=>exact(x,checkpointFields)&&checkpointFields.every(k=>x[k]===checkpoint[k]);
 if(!matches(two?gasCheckpoint:externalCheckpoint)||!matches(distributorCheckpoint))reject(two?'two-system checkpoint mismatch':'independent checkpoint mismatch');
 if(!first.report.size.storageFits)reject('genesis exceeds manifest capacity');
 if(!first.report.compatibilityRevisionAvailable)reject('no compatibility revision available');
 return {...first.report,phase:'fenced',proposedPhase:'active',syntheticProofConsistent:true,checkpoint,...(two?{policy:input.policy}:{}),proofDigest:hash({target,fence,anchor,...(two?{policy:input.policy,gasCheckpoint}:{externalCheckpoint}),distributorCheckpoint}),
  productionPrerequisites:['verify real legacy stop and ingress fence under writer locks','verify real private storage ownership and exclusive remote claim',two?'verify GAS and distributor genesis equality; accept unreplicated disk loss risk':'verify external high-water checkpoint independently','operator-approved bootstrap transport and production rollout']};
}
