// Explicit initial staging activation only. No filesystem or credential lookup;
// caller supplies existing transport credentials only to measure exact request size.
import {createHash} from 'node:crypto';
const LIMIT=220000, CHUNK_LIMIT=60000, TOTAL_LIMIT=8*1024*1024, LOCAL_LIMIT=32*1024*1024;
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const counter=x=>Number.isSafeInteger(x)&&x>=0;
const ownerOK=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const requestSize=(action,generation,key,params)=>JSON.stringify({action,generation,key,...params}).length;
const sampleOwner='00000000-0000-0000-0000-000000000000';

// Use UTF-16 character counts, the existing GAS body limit's exact unit,
// without separating a valid surrogate pair across immutable Drive files.
export function splitBootstrapJson(serialized){
 if(typeof serialized!=='string'||!serialized.length||serialized.length>TOTAL_LIMIT)throw Error('bootstrap size exceeds limit');
 const chunks=[];
 for(let start=0;start<serialized.length;){
  let end=Math.min(start+CHUNK_LIMIT,serialized.length);
  if(end<serialized.length&&/[\uD800-\uDBFF]/.test(serialized[end-1])&&/[\uDC00-\uDFFF]/.test(serialized[end]))end--;
  chunks.push(serialized.slice(start,end));start=end;
 }
 // A maximal 8 MiB string consumes at most ceil(8 MiB / 59999) = 140
 // chunks even with surrogate-pair adjustment, below the GAS limit of 256.
 return chunks;
}

// Called before claiming an owner. Oversized persisted manifests and any
// requests exceeding the exact JSON body limit are rejected, never trimmed.
export function planBootstrap({snapshot,model,generation,key}){
 const initialized=model.initialize(snapshot);
 if(!initialized.ok||initialized.envelope.state.generation!==generation)throw Error('invalid bootstrap snapshot');
 const envelope=initialized.envelope,serialized=JSON.stringify(snapshot);
 const gasManifest={schema:1,genesisDigest:envelope.digest,ledger:{confirmed:envelope,revision:0,pending:[]},projected:[]};
 const localData={genesis:envelope,head:envelope,journal:[],ackedSeq:0};
 if(JSON.stringify(gasManifest).length>TOTAL_LIMIT||Buffer.byteLength(JSON.stringify({data:localData,digest:hash(localData)}))>LOCAL_LIMIT)throw Error('bootstrap manifest capacity');
 if(requestSize('journal_init',generation,key,{snapshot,owner:sampleOwner})<=LIMIT)return {envelope,mode:'direct',snapshot:structuredClone(snapshot)};
 const chunks=splitBootstrapJson(serialized),expectedDigest=envelope.digest;
 const progress={owner:sampleOwner,expectedDigest};
 const sizes=[
  requestSize('journal_bootstrap_begin',generation,key,{...progress,totalChunks:chunks.length,totalChars:serialized.length}),
  ...chunks.map((data,index)=>requestSize('journal_bootstrap_chunk',generation,key,{...progress,index,data})),
  requestSize('journal_bootstrap_seal',generation,key,progress)
 ];
 if(sizes.some(size=>size>LIMIT))throw Error('bootstrap request exceeds limit');
 return {envelope,mode:'chunked',chunks,totalChars:serialized.length};
}
function readProgress(r,plan,generation){
 if(!exact(r,['ok','generation','expectedDigest','nextIndex','receivedChars','duplicate','sealed'])||r.ok!==true||r.generation!==generation||
   r.expectedDigest!==plan.envelope.digest||!counter(r.nextIndex)||r.nextIndex>plan.chunks.length||!counter(r.receivedChars)||
   r.receivedChars!==plan.chunks.slice(0,r.nextIndex).reduce((sum,data)=>sum+data.length,0)||typeof r.duplicate!=='boolean'||typeof r.sealed!=='boolean'||
   (r.sealed&&(!r.duplicate||r.nextIndex!==plan.chunks.length)))throw Error('bootstrap progress unconfirmed');
 return r;
}

// No automatic recreation or different snapshot after an ambiguous response.
// Explicit rerun with the same owner and snapshot resumes begin, proving each
// previously accepted prefix chunk by exact duplicate replay. A seal response
// alone never permits local startup: caller also independently journal_reads.
export async function importBootstrap({plan,owner,generation,gas,remoteMode='staging-isolated'}){
 if(!['staging-isolated','staging-cutover-rehearsal','staging-synthetic-witnessed','production-two-system'].includes(remoteMode)||!ownerOK(owner)||plan.envelope.state.generation!==generation)throw Error('invalid bootstrap authority');
 if(plan.mode==='direct'){await gas('journal_init',{snapshot:plan.snapshot,owner});return;}
 if(plan.mode!=='chunked')throw Error('invalid bootstrap transport');
 const common={owner,expectedDigest:plan.envelope.digest};
 const started=readProgress(await gas('journal_bootstrap_begin',{...common,totalChunks:plan.chunks.length,totalChars:plan.totalChars}),plan,generation);
 if(!started.duplicate&&started.nextIndex!==0)throw Error('bootstrap reservation unconfirmed');
 if(!started.sealed){
  const resume=started.nextIndex;
  for(let index=0;index<plan.chunks.length;index++){
   const data=plan.chunks[index],received=readProgress(await gas('journal_bootstrap_chunk',{...common,index,data}),plan,generation);
   if(received.sealed||(index<resume?(!received.duplicate||received.nextIndex!==resume):(received.duplicate||received.nextIndex!==index+1)))throw Error('bootstrap chunk acknowledgement unconfirmed');
  }
 }
 const sealed=await gas('journal_bootstrap_seal',common);
 if(sealed?.ok!==true||sealed.generation!==generation||sealed.authority!=='distributor'||sealed.mode!==remoteMode||
   sealed.claimed!==true||sealed.claimedOwner!==owner||sealed.pendingCount!==0||!Array.isArray(sealed.pending)||sealed.pending.length!==0||sealed.blocked!==null||
   !same(sealed.confirmed,plan.envelope))throw Error('bootstrap seal unconfirmed');
}
