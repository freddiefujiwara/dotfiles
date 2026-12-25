#!/usr/bin/env node
// Explicit staging-only unified delivery daemon. The legacy service remains
// the default. Run from the reviewed repository checkout, not legacy setup.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createJournalModel,latestId} from '../prototype/whiteboard/unified-journal.mjs';
import {openStageWriter} from '../prototype/whiteboard/durable-writer.mjs';
import {openWitnessedWriter} from '../prototype/whiteboard/witnessed-writer.mjs';
import {createWitnessClient} from '../prototype/whiteboard/production-witness.mjs';
import {planBootstrap,importBootstrap} from '../prototype/whiteboard/chunked-bootstrap.mjs';
import {validCutoverProofConfig,verifyCutoverRehearsal,cutoverDirectoryDigest} from '../prototype/whiteboard/cutover-rehearsal-admission.mjs';
import {transportMode,validTransportScope} from './whiteboard-transport-contract.mjs';

const fail=error=>({ok:false,error});
const idOK=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const privateSecret=s=>typeof s==='string'&&s.length>=32;
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const safeError=error=>typeof error==='string'&&['busy','forbidden','generation mismatch','journal not initialized','snapshot conflict','operation id conflict','pending conflict','record conflict','history capacity','unified forbidden','journal commit unconfirmed','journal unavailable','projection receipt mismatch','projection challenge unconfirmed','projection challenge unavailable','projection challenge consume unconfirmed','projection attestation rejected','projection previous mismatch','writer already claimed','writer claim required'].includes(error)?error:'journal rejected';

// Exact canonical shape used by the legacy distributor. No legacy service
// import: importing it would start the old socket and read its real files.
function normalize(s) {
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
const model=createJournalModel(normalize);
const witnessedMode=c=>['synthetic-witnessed','synthetic-witnessed-projection'].includes(c.mode);
const projectionMode=c=>c.mode==='synthetic-witnessed-projection';
const productionTwoSystem=c=>['production-two-system','synthetic-production-two-system'].includes(c.mode);
const cutoverMode=c=>c.mode==='synthetic-cutover-rehearsal'||productionTwoSystem(c);
const remoteMode=c=>projectionMode(c)?'staging-synthetic-witnessed':productionTwoSystem(c)?'production-two-system':cutoverMode(c)?'staging-cutover-rehearsal':'staging-isolated';
const required=['mode','generation','key','viewToken','endpoint','directory','listenPort'];
function loadConfig(file){
 const real=fs.realpathSync(file),stat=fs.statSync(real);
 if(real!==path.resolve(file)||!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0)throw Error('private configuration file required');
 const c=JSON.parse(fs.readFileSync(real,'utf8'));
 const rehearsal=cutoverMode(c),witnessed=witnessedMode(c);
 if(!exact(c,[...required,...['bootstrap','remoteTimeoutMs','transportScope'].filter(k=>Object.hasOwn(c,k)),...(rehearsal?['cutoverProof']:[]),...(witnessed?['witness','witnessIdentity','witnessGenesis']:[])])||
    !idOK(c.generation)||!privateSecret(c.key)||!privateSecret(c.viewToken)||c.key===c.viewToken||
    !integer(c.listenPort)||c.listenPort>65535||typeof c.directory!=='string'||Object.hasOwn(c,'transportScope')&&!validTransportScope(c.transportScope))throw Error('invalid unified configuration');
 const url=new URL(c.endpoint);
 const loopback=process.env.WHITEBOARD_UNIFIED_TEST==='1'&&url.protocol==='http:'&&url.hostname==='127.0.0.1';
 const local=c.mode==='synthetic-local'&&loopback;
 const wi=c.witnessIdentity;
 const gated=witnessed&&loopback&&process.env.WHITEBOARD_UNIFIED_WITNESS_TEST==='1'&&
  exact(wi,['scope','generation','owner','hostDigest','writerDirectoryDigest','proofDigest'])&&wi.scope===c.transportScope&&idOK(wi.scope)&&wi.generation===c.generation&&
  typeof wi.owner==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(wi.owner)&&
  ['hostDigest','writerDirectoryDigest','proofDigest'].every(k=>idOK(wi[k]))&&idOK(c.witnessGenesis)&&
  exact(c.witness,['mode','endpoint','jwk','keyId','clientToken'])&&c.witness.mode==='synthetic-witness';
 if(gated){createWitnessClient(c.witness);if(new URL(c.witness.endpoint).origin===url.origin)throw Error('independent witness endpoint required');}
 const proof=c.cutoverProof,validProof=rehearsal&&validCutoverProofConfig(proof)&&(proof.policy!=='two-system-async'||proof.scope===c.transportScope);
 const cutover=c.mode==='synthetic-cutover-rehearsal'&&loopback&&process.env.WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL==='1'&&validProof&&!Object.hasOwn(proof,'scriptId');
 const twoProof=validProof&&proof.policy==='two-system-async'&&Object.hasOwn(proof,'scriptId')&&Object.hasOwn(proof,'deploymentId');
 const prod=c.mode==='production-two-system'&&twoProof&&process.env.WHITEBOARD_UNIFIED_TWO_SYSTEM_PRODUCTION==='1'&&process.env.WHITEBOARD_UNIFIED_TEST!=='1'&&c.listenPort>=1024&&url.href==='https://script.google.com/macros/s/'+proof.deploymentId+'/exec';
 const simulatedProd=c.mode==='synthetic-production-two-system'&&twoProof&&loopback&&process.env.WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL==='1';
 const stage=c.mode==='staging-isolated'&&url.protocol==='https:'&&url.hostname==='script.google.com'&&/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname)&&c.listenPort>=1024;
 if((!local&&!stage&&!cutover&&!gated&&!prod&&!simulatedProd)||url.username||url.password||url.search||url.hash)throw Error('staging fence required');
 if(Object.hasOwn(c,'remoteTimeoutMs')&&(!stage&&!prod||!integer(c.remoteTimeoutMs)||c.remoteTimeoutMs<15000||c.remoteTimeoutMs>90000))throw Error('invalid staging remote timeout');
 const dir=fs.realpathSync(c.directory),ds=fs.statSync(dir);
 if(dir!==c.directory||!path.basename(dir).startsWith('whiteboard-unified-')||!ds.isDirectory()||ds.uid!==process.getuid()||(ds.mode&0o077)!==0)throw Error('private unified directory required');
 if((cutover||simulatedProd)&&(path.dirname(dir)!==fs.realpathSync(os.tmpdir())||!path.basename(dir).startsWith('whiteboard-unified-cutover-rehearsal-')||cutoverDirectoryDigest(c.generation,proof.expectedOwner,dir)!==proof.writerDirectoryDigest))throw Error('private cutover rehearsal directory required');
 if(prod&&(!path.basename(dir).startsWith('whiteboard-unified-production-')||path.dirname(dir)===fs.realpathSync(os.tmpdir())||cutoverDirectoryDigest(c.generation,proof.expectedOwner,dir)!==proof.writerDirectoryDigest))throw Error('private production directory required');
 if(path.basename(dir).startsWith('whiteboard-unified-production-')&&!prod)throw Error('production directory cannot enter another mode');
 if(path.basename(dir).startsWith('whiteboard-unified-witness-')&&!gated)throw Error('witnessed fixture cannot use ordinary stage');
 if(gated&&projectionMode(c)!==path.basename(dir).startsWith('whiteboard-unified-witness-projection-'))throw Error('witness projection directory mismatch');
 if(gated&&(path.dirname(dir)!==fs.realpathSync(os.tmpdir())||!path.basename(dir).startsWith('whiteboard-unified-witness-')||cutoverDirectoryDigest(c.generation,wi.owner,dir)!==wi.writerDirectoryDigest))throw Error('private witnessed fixture directory required');
 if(c.bootstrap!==undefined&&(!model.initialize(c.bootstrap).ok||c.bootstrap.generation!==c.generation))throw Error('invalid bootstrap snapshot');
 return c;
}
class RemoteError extends Error{constructor(reason){super(reason);this.reason=reason;}}
function createRemote(c){
 return async(action,params={})=>{
  const signal=AbortSignal.timeout(c.remoteTimeoutMs??15000);
  let r=await fetch(c.endpoint,{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:JSON.stringify({action,generation:c.generation,key:c.key,...params}),signal,redirect:'manual'});
  // Apps Script ContentService normally redirects to a read-once result URL.
  // Never forward the POST body or credential to a redirected endpoint.
  if([302,303].includes(r.status)&&['staging-isolated','production-two-system'].includes(c.mode)){
   const url=new URL(r.headers.get('location'));
   if(url.protocol!=='https:'||url.hostname!=='script.googleusercontent.com'||url.username||url.password)throw Error('invalid response redirect');
   r=await fetch(url,{signal,redirect:'error'});
  }
  if(!r.ok)throw Error('journal transport unavailable');
  const data=await r.json();
  if(data?.ok!==true)throw new RemoteError(safeError(data?.error));
  return data;
 };
}
function ownerFor(c,initialize){
 const file=path.join(c.directory,'owner.json');
 if(!fs.existsSync(file)){
  if(!initialize)throw Error('durable writer owner missing');
  const fd=fs.openSync(file,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify({generation:c.generation,owner:c.cutoverProof?.expectedOwner??c.witnessIdentity?.owner??randomUUID()}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const dirFd=fs.openSync(c.directory,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
 }
 const stat=fs.lstatSync(file);
 if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.size>1024)throw Error('invalid writer owner file');
 const value=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!exact(value,['generation','owner'])||value.generation!==c.generation||c.cutoverProof&&value.owner!==c.cutoverProof.expectedOwner||c.witnessIdentity&&value.owner!==c.witnessIdentity.owner||typeof value.owner!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.owner)))throw Error('invalid writer owner');
 return value.owner;
}
function verifyRemote(c,r,owner,releasing=false){
 if(r.generation!==c.generation||r.authority!=='distributor'||r.mode!==remoteMode(c)||!((r.claimed===true&&r.claimedOwner===owner)||(releasing&&r.claimed===false&&r.claimedOwner===null))||!integer(r.revision)||
    !model.verify(r.confirmed)||r.confirmed.state.generation!==c.generation||!Array.isArray(r.pending)||r.pendingCount!==r.pending.length||r.latestId!==latestId(r.confirmed))throw new RemoteError('generation mismatch');
 return r;
}
async function start(c,initialize,release){
 const gas=createRemote(c),file=path.join(c.directory,'manifest.json'),exists=fs.existsSync(file);
 if(initialize&&(exists||!c.bootstrap))throw Error('explicit initial snapshot required, existing manifest cannot be initialized');
 if(!exists&&!initialize)throw Error('manifest missing; explicit initialization required');
 const bootstrapPlan=initialize?planBootstrap({snapshot:c.bootstrap,model,generation:c.generation,key:c.key}):null;
 const rehearsal=cutoverMode(c),witnessed=witnessedMode(c);
 if(witnessed&&release)throw Error('synthetic witnessed release disabled');
 if(witnessed&&initialize&&bootstrapPlan.envelope.digest!==c.witnessGenesis)throw Error('witnessed genesis mismatch');
 const proof=c.cutoverProof,projectionWitnessed=projectionMode(c),projectionClient=projectionWitnessed?createWitnessClient(c.witness):null;
 if(projectionWitnessed){
  // Read-only capability before creating a local owner or touching a remote
  // claim. Never probe an ordinary stage by attempting a write.
  const probe=await gas('journal_projection_probe',{owner:c.witnessIdentity.owner});
  if(!exact(probe,['ok','mode','generation','owner','genesisDigest'])||probe.mode!==remoteMode(c)||
     probe.generation!==c.generation||probe.owner!==c.witnessIdentity.owner||probe.genesisDigest!==c.witnessGenesis)throw Error('projection witness endpoint mismatch');
 }
 // Explicit rehearsal only. The management side must already have claimed
 // the exact owner. No identity creation/claim or local disk mutation occurs
 // before the independently pinned proof and phase are checked.
 const gate=async phase=>verifyCutoverRehearsal({response:await gas('journal_cutover_read',{owner:proof.expectedOwner}),generation:c.generation,proof,phase});
 if(rehearsal){
  if(release)throw Error('cutover rehearsal release requires operator workflow');
  await gate(initialize?'fenced':'active');
  if(initialize&&(bootstrapPlan.envelope.digest!==proof.genesisDigest||bootstrapPlan.envelope.state.records.some(r=>r.order>proof.legacyRevisionBase)))throw Error('cutover rehearsal bootstrap mismatch');
 }
 const owner=ownerFor(c,initialize);
 // Only explicit initial activation can create an owner claim. A normal
 // restart must prove the SAME claim still exists; never silently reacquire
 // missing ownership or replace a different directory's owner.
 if(initialize){
  if(projectionWitnessed){
   // The dedicated GAS gate refuses all reads before exact owner binding.
   // Prove independent genesis before installing that synthetic claim.
   await projectionClient('checkpoint-read',{...c.witnessIdentity,checkpoint:{seq:0,digest:c.witnessGenesis}});
   const claimed=await gas('journal_claim',{owner});
   if(claimed.claimedOwner!==owner||claimed.generation!==c.generation)throw Error('owner claim unconfirmed');
  }
  try{
   const pre=await gas('journal_read',{owner});
   const bootstrap=model.initialize(c.bootstrap);
   if(pre.generation!==c.generation||pre.authority!=='distributor'||pre.mode!==remoteMode(c)||!bootstrap.ok||
      !eq(pre.confirmed,bootstrap.envelope)||!Array.isArray(pre.pending)||pre.pending.length||pre.blocked||
      (pre.claimed&&pre.claimedOwner!==owner))throw Error('remote bootstrap not identical');
  }catch(e){
   if(!(e instanceof RemoteError)||e.reason!=='journal not initialized')throw e;
  }
  if(!rehearsal&&!projectionWitnessed){
   const claimed=await gas('journal_claim',{owner});
   if(claimed.claimedOwner!==owner||claimed.generation!==c.generation)throw Error('owner claim unconfirmed');
  }
 }
 const readRemote=async()=>verifyRemote(c,await gas('journal_read',{owner}),owner,release);
 let remote;
 try{remote=await readRemote();}
 catch(e){
  if(!initialize||!(e instanceof RemoteError)||e.reason!=='journal not initialized')throw e;
  await importBootstrap({plan:bootstrapPlan,owner,generation:c.generation,gas,remoteMode:remoteMode(c)});
  remote=await readRemote();
 }
 let initial;
 if(initialize){
  const result=model.initialize(c.bootstrap);
  if(!result.ok||remote.pending.length||remote.blocked||remote.confirmed.state.seq!==0||!eq(result.envelope,remote.confirmed))throw Error('remote bootstrap not identical');
  initial=result.envelope;
 }
 const anchor={generation:c.generation,seq:remote.confirmed.state.seq,digest:remote.confirmed.digest};
 const clients=new Set(),strictTransport=Object.hasOwn(c,'transportScope');
 const tagged=event=>strictTransport?{...event,generation:c.generation}:event;
 let blocked=remote.blocked?'pending conflict':null,recovering=remote.pending.length>0,syncing=false,closed=false;
 let displayCursor=Date.now(),display=null,historyChanged=null;
 const writer=witnessed?await openWitnessedWriter({mode:'synthetic-commit-witness',directory:c.directory,model,initial,genesis:c.witnessGenesis,identity:c.witnessIdentity,witness:c.witness,remoteAnchor:anchor,notify:(result,s)=>broadcastCommit(result,s)}):
  openStageWriter({directory:c.directory,model,initial,anchor,kernelLock:c.mode==='synthetic-local'||(rehearsal&&proof.policy==='two-system-async'),expectedGenesisDigest:proof?.genesisDigest,notify:result=>broadcastCommit(result)});
 if(witnessed&&!writer.status().ok){writer.close();throw Error('witnessed startup reconciliation required');}
 if(writer.status().ackedSeq>anchor.seq){writer.close();throw Error('remote rollback behind durable acknowledgement');}
 if(rehearsal){
  try{
   await gate(initialize?'fenced':'active');
   if(initialize){
    // A fenced rehearsal may prepare exactly one verified local manifest,
    // but never open a listener or accept commands before operator activation.
    const checked=await readRemote(),state=writer.status();
    if(state.pending||checked.pendingCount||checked.blocked||state.head.digest!==proof.genesisDigest||checked.confirmed.digest!==proof.genesisDigest||!eq(state.head,checked.confirmed))throw Error('cutover rehearsal preparation unconfirmed');
    writer.close();console.log('whiteboard cutover rehearsal prepared; listener disabled');return;
   }
  }catch(e){writer.close();throw e;}
 }
 if(release){
  try{
   const status=writer.status();
   if(status.pending||remote.pending.length||remote.blocked||status.head.digest!==remote.confirmed.digest||status.head.state.seq!==remote.confirmed.state.seq)throw Error('writer not settled');
   const released=await gas('journal_release',{owner,expectedSeq:status.head.state.seq,expectedDigest:status.head.digest});
   if(released.generation!==c.generation||released.claimedOwner!==null)throw Error('release unconfirmed');
   console.log('whiteboard unified staging claim released');
  }finally{writer.close();}
  return;
 }
 function state(){return writer.status();}
 function unavailable(){return witnessed&&!state().ok;}
 function closeSubscribers(){for(const client of clients)client.end();clients.clear();}
 const metadata=r=>({id:r.id,contentId:r.contentId,version:r.version,order:r.order,rev:String(r.order),inserted:r.inserted});
 const entry=r=>({...metadata(r),board:r.board});
 const pendingCount=()=>state().pending;
 function snapshot(s=state()){
  const head=s.head,records=head.state.records,latest=records.at(-1);
  return {ok:true,unified:true,generation:c.generation,seq:head.state.seq,digest:head.digest,latestId:latestId(head),
   rev:String(head.state.seq+1),id:latest?.id??null,contentId:latest?.contentId??null,board:latest?.board??null,serverTime:Date.now(),
   pendingCount:s.pending,blocked:blocked??(recovering?'pending recovery':null),displayCursor,historyCursor:head.state.seq};
 }
 function send(event){const msg='data: '+JSON.stringify(event)+'\n\n';for(const client of clients){try{client.write(msg);}catch{}}}
 function broadcastCommit(result,verifiedState){
  const s=result.envelope.state,id=result.receipt.id,record=s.records.find(r=>r.id===id);
  historyChanged=tagged({action:'history_updated',id,cursor:s.seq,...(record?{entry:entry(record),pending:true}:{error:'not found'})});
  send({...snapshot(verifiedState),action:'journal_committed',receipt:result.receipt,historyChanged});
  send(historyChanged);
 }
 function lockReason(){return blocked??(recovering?'pending recovery':state().stopped?'writer stopped':null);}
 async function project(row){
  try{
   const params={owner,op:row.op,receipt:row.receipt,digest:row.digest};
   if(projectionWitnessed){
    const challenge=await gas('journal_projection_challenge',params);
    const previous={seq:row.op.expectedSeq,digest:row.op.expectedDigest},checkpoint={seq:row.receipt.seq,digest:row.digest};
    const sameCheckpoint=(a,b)=>exact(a,['seq','digest'])&&a.seq===b.seq&&a.digest===b.digest;
    if(!exact(challenge,['ok','nonce','issuedAt','previous','checkpoint','opId'])||!idOK(challenge.nonce)||!integer(challenge.issuedAt)||
       !sameCheckpoint(challenge.previous,previous)||!sameCheckpoint(challenge.checkpoint,checkpoint)||challenge.opId!==row.op.opId)throw Error('projection challenge mismatch');
    const signed=await projectionClient('projection',{...c.witnessIdentity,previous,checkpoint,opId:row.op.opId},{nonce:challenge.nonce,issuedAt:challenge.issuedAt});
    params.attestation=signed.attestation;
   }
   const response=await gas('journal_project',params);
   return {generation:response.generation,receipt:response.receipt,digest:response.digest};
  }catch(e){
   if(e instanceof RemoteError&&!['busy','journal commit unconfirmed','journal unavailable','projection challenge unconfirmed','projection challenge unavailable','projection challenge consume unconfirmed'].includes(e.reason))blocked=e.reason;
   throw e;
  }
 }
 async function synchronize(){
  if(closed||syncing||blocked||state().stopped)return;
  if(unavailable()){
   const checked=await writer.reconcile();
   if(checked.ok)closeSubscribers();
   if(unavailable())return;
  }
  syncing=true;
  try{
   // A local accepted operation is always delivered before speculative GAS
   // fallback work. Never rewrite the original receipt/digest to match a
   // later projection. Ambiguous responses leave the exact journal queued.
   while(!closed){
    while(!unavailable()&&state().pending){
     const result=await writer.flushOne(project);
     if(!result.ok)return;
    }
    let r;
    try{r=await readRemote();}
    catch(e){if(e instanceof RemoteError&&e.reason!=='busy')blocked=e.reason;return;}
    if(closed||unavailable())return;
    if(state().pending)continue; // a new local commit raced this read
    if(r.confirmed.digest!==state().head.digest||r.confirmed.state.seq!==state().head.state.seq){blocked='projection mismatch';return;}
    if(r.blocked){blocked='pending conflict';return;}
    if(!r.pending.length){recovering=false;return;}
    recovering=true;
    const op=r.pending[0],result=witnessed?await writer.apply(op):writer.apply(op);
    if(!result.ok){if(unavailable()){closeSubscribers();return;}blocked='pending conflict';return;}
    if(result.duplicate){
     const row=writer.committed(op.opId);
     if(!row){blocked='pending conflict';return;}
     const ack=await project(row);
     if(!eq(ack,{generation:c.generation,receipt:row.receipt,digest:row.digest}))return;
    }
    // A newly committed fallback now joins the local durable outbox. The
    // next iteration projects it; GAS settles only the exact FIFO head.
   }
  }catch{}finally{syncing=false;}
 }
 // Idle scans are slower than local commit delivery: GAS may read a large
 // private manifest on every scan. A local commit still kicks immediately.
 const timer=setInterval(()=>{void synchronize();},5000);timer.unref();
 const ping=setInterval(()=>{for(const c of clients){try{c.write(': ping\n\n');}catch{}}},25000);ping.unref();
 function read(body){
  const s=state(),records=s.head.state.records;
  switch(body.action){
   case 'read_view':case 'journal_read_view':{
    const data=snapshot();
    if(body.action==='journal_read_view')data.records=records.map(metadata);
    if(display&&integer(body.displayAfter)&&body.displayAfter<displayCursor)data.display=display;
    if(historyChanged&&integer(body.historyAfter)&&body.historyAfter<historyChanged.cursor)data.historyChanged=historyChanged;
    return data;
   }
   case 'history_list':{
    const known=body.knownIds??[];
    if(!Array.isArray(known)||known.length>20||!known.every(idOK))return fail('invalid history ids');
    return {ok:true,unified:true,generation:c.generation,seq:s.head.state.seq,digest:s.head.digest,latestId:s.latestId,
     entries:[...records].reverse().map(metadata),orderedIds:records.map(r=>r.id),deletedIds:known.filter(id=>s.head.state.tombstones.some(t=>t.id===id))};
   }
   case 'history_get':{
    if(!idOK(body.id))return fail('invalid history id');
    const r=records.find(r=>r.id===body.id);
    if(!r)return fail('not found');
    return {ok:true,entry:entry(r),...(body.edit===true?{editable:true}:{}),generation:c.generation,seq:s.head.state.seq,digest:s.head.digest,pending:s.pending>0};
   }
   case 'show_history':{
    if(!idOK(body.id)||!records.some(r=>r.id===body.id))return fail('not found');
    displayCursor=Math.max(Date.now(),displayCursor+1);display=tagged({action:'show_history',id:body.id,cursor:displayCursor});
    send(display);return {ok:true,...display};
   }
  }
 }
 const actions={journal_apply:null,publish_view:'publish',write_view:'publish',insert_history:'insert',history_update:'edit',delete_history:'delete'};
 async function write(body){
  if(!Object.hasOwn(actions,body.action))return [409,fail('canonical operation required')];
  if(!body.op||!body.op.type||actions[body.action]&&actions[body.action]!==body.op.type)return [409,fail('canonical operation required')];
  const reason=lockReason();
  // Exact already-committed retries stay readable even while recovery is
  // blocked, but never create a new operation while ownership is uncertain.
  if(reason&&!writer.committed(body.op.opId))return [409,fail(reason)];
  const result=witnessed?await writer.apply(body.op):writer.apply(body.op);
  if(!result.ok){if(unavailable()){closeSubscribers();return [503,fail('witness boundary unavailable')];}return [409,result];}
  const s=state(),row=writer.committed(body.op.opId);
  void synchronize();
  return [200,{ok:true,duplicate:result.duplicate,generation:c.generation,receipt:result.receipt,committedDigest:row.digest,seq:s.head.state.seq,digest:s.head.digest,latestId:s.latestId,rev:String(s.head.state.seq+1),pending:row.receipt.seq>s.ackedSeq}];
 }
 const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  res.setHeader('Access-Control-Allow-Origin','https://freddiefujiwara.com');
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type');
  res.setHeader('Cache-Control','no-store');
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
  if(req.method==='GET'){
   if(url.searchParams.get('t')!==c.viewToken)return json(404,fail('not found'));
   if(strictTransport&&url.searchParams.get('g')!==c.generation)return json(409,fail('generation mismatch'));
   if(unavailable())return json(503,fail('witness boundary unavailable'));
   if(url.pathname.endsWith('/events')){
    res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.write('data: '+JSON.stringify(snapshot())+'\n\n');clients.add(res);req.on('close',()=>clients.delete(res));return;
   }
   return json(200,snapshot());
  }
  if(req.method!=='POST')return json(404,fail('not found'));
  let raw='',tooLarge=false;
  req.on('data',chunk=>{if(tooLarge)return;raw+=chunk;if(raw.length>220000){tooLarge=true;raw='';}});
  req.on('end',async()=>{
   if(tooLarge)return json(413,fail('invalid request'));
   try{
    const body=JSON.parse(raw);
    if(!body||body.token!==c.viewToken)return json(403,fail('forbidden'));
    if(body.action==='transport_mode'){const response=transportMode(unavailable()?'frozen':'unified',c.transportScope,unavailable()?null:c.generation);return json(response.ok?200:409,response);}
    if(strictTransport&&body.generation!==c.generation)return json(409,fail('generation mismatch'));
    if(unavailable())return json(503,fail('witness boundary unavailable'));
    const result=read(body);
    if(result!==undefined)return json(200,result);
    const [status,value]=await write(body);return json(status,value);
   }catch{return json(400,fail('invalid request'));}
  });
 });
 function stop(){
  if(closed)return;
  closed=true;clearInterval(timer);clearInterval(ping);
  for(const client of clients)client.end();clients.clear();
  server.close();if(witnessed){try{writer.close();}catch{process.exitCode=1;}return;}writer.close();
 }
 try{
  // Block normal writes from the first request if boot observed fallback
  // work; no asynchronous startup window before the recovery guard.
  await new Promise((resolve,reject)=>{
   server.once('error',reject);
   server.listen(c.listenPort,'127.0.0.1',resolve);
  });
 }catch(e){stop();throw e;}
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 console.log('whiteboard-unified-server on 127.0.0.1:'+server.address().port);
 void synchronize();
}
try{
 const args=process.argv.slice(2);
 if(args.length<1||args.length>2||args[1]!==undefined&&!['--initialize','--release'].includes(args[1]))throw Error('usage');
 await start(loadConfig(args[0]),args[1]==='--initialize',args[1]==='--release');
}catch{
 // Never reveal configuration, keys, remote response or board data in logs.
 console.error('whiteboard unified staging startup refused');process.exitCode=1;
}
