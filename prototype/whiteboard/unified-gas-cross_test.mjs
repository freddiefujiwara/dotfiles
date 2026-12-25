import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createJournalModel,latestId} from './unified-journal.mjs';
import {cutoverDirectoryDigest} from './cutover-rehearsal-admission.mjs';
import {createWitnessClient,witnessKeyId} from './production-witness.mjs';
import {openSyntheticWitnessAuthority} from './durable-witness-authority.mjs';

const source=fs.readFileSync(new URL('../../.bin/whiteboard-server.mjs',import.meta.url),'utf8');
const start=source.indexOf('function validate(s)'),end=source.indexOf('\nconst clients',start);
assert.ok(start>=0&&end>start);
const normalize=b=>JSON.parse(JSON.stringify(vm.runInNewContext(source.slice(start,end)+'\nvalidate')(b)));
const model=createJournalModel(normalize);
const serverFile=fileURLToPath(new URL('../../.bin/whiteboard-unified-server.mjs',import.meta.url));
const generation='a'.repeat(64),key='journal-internal-'.padEnd(48,'k'),viewToken='synthetic-view-'.padEnd(48,'v');
const id=n=>n.toString(16).padStart(64,'0'),opId=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const board=text=>({schema:1,demo:true,objects:[{id:'title',type:'text',x:0,y:0,w:100,h:20,text}]});
const snapshot={generation,records:[],tombstones:[],complete:true};
const genesis=model.initialize(snapshot).envelope;
const command=(head,type,id,n,extra)=>({generation,opId:opId(n),expectedSeq:head.state.seq,expectedDigest:head.digest,type,id,...extra});
const publish=(head,n,text)=>command(head,'publish',id(n),n,{board:board(text),evictId:null});
const result=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.envelope;};
const localFetch=(url,opts={})=>fetch(url,{...opts,signal:opts.signal??AbortSignal.timeout(1500)});
async function eventually(fn,description='condition',ms=7000){
 const deadline=Date.now()+ms;let last;
 while(Date.now()<deadline){
  try{last=await fn();if(last)return last;}catch(e){last=e;}
  await sleep(30);
 }
 assert.fail(description+' not satisfied: '+(last instanceof Error?last.message:JSON.stringify(last)));
}
async function listen(s){s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;}
async function freePort(){const s=createServer();const port=await listen(s);await new Promise(r=>s.close(r));return port;}

const token=viewToken,stage='synthetic-stage',folderId='synthetic-unified-folder',pointer='UNIFIED_JOURNAL_POINTER',claimKey='UNIFIED_JOURNAL_CLAIM',uploadKey='UNIFIED_JOURNAL_BOOTSTRAP',cutoverState='UNIFIED_CUTOVER_STATE',cutoverProof='UNIFIED_CUTOVER_PROOF',productionChallenge='UNIFIED_PRODUCTION_CHALLENGE';
const ownerId='00000000-0000-4000-8000-000000000001';
const hash=b=>createHash('sha256').update(JSON.stringify(b)).digest('hex');
// Local manual cross-CIT: execute only the reviewed GAS adapter sources
// from a caller-specified checkout, with synthetic services and loopback HTTP.
const gasDirectory=process.env.WHITEBOARD_GAS_ADAPTER_CHECKOUT;
assert.ok(gasDirectory,'WHITEBOARD_GAS_ADAPTER_CHECKOUT is required');
const expectedSources={'Code.js':'cc92a392caefb34df9aae20b43e104dbbe9a202f7cbcde8aa6444042c0c321b2','UnifiedJournal.js':'c80c66fe7db0de812dcafedd4e10ae9a646b5da28b249c933fe2c105ad409a34','UnifiedAdapter.js':'077e99e54fc9aaccf6552f697282ecfa346c9483f0100134439e358a396de00c','JwtLibrary.js':'80ec32b73496d51270251f8d108d970b985200747d77a055218b76a19f75d71b'};
const sources=Object.entries(expectedSources).map(([name,digest])=>{
 const bytes=fs.readFileSync(path.join(gasDirectory,name));
 assert.equal(createHash('sha256').update(bytes).digest('hex'),digest,'unexpected GAS source; refuse to execute');
 return {name,source:bytes.toString('utf8')};
});
function gasFixture(options={}){
 const values={SYNTHETIC_DEMO_ENABLED:'true',BOARD_JSON_FILE_ID:'seed',VIEW_TOKEN:token,BOARD_WRITE_KEY:'old-write-key'.repeat(3),MAGIC_TOKEN:'old-magic-key'.repeat(3),
  UNIFIED_JOURNAL_ENABLED:'true',UNIFIED_JOURNAL_ENV:'staging',UNIFIED_JOURNAL_STAGING_SCRIPT_ID:stage,UNIFIED_JOURNAL_GENERATION:generation,
  UNIFIED_JOURNAL_KEY:key,UNIFIED_JOURNAL_FOLDER_ID:folderId,...options.values};
 const calls={allocated:0,sets:0,claimSets:0,released:0,folderReads:0},files=new Map(),fault={...options.fault};
 const owner={getEmail:()=> 'owner@example.invalid'},resource=(extra={})=>({getOwner:()=>owner,getViewers:()=>[],getEditors:()=>[],getSharingAccess:()=> 'PRIVATE',isTrashed:()=>false,...extra});
 const props={getProperty:k=>values[k],setProperty:(k,v)=>{assert.ok([pointer,claimKey,uploadKey,cutoverState,productionChallenge,'UNIFIED_PROJECTION_WITNESS_BINDING','UNIFIED_PROJECTION_WITNESS_CHALLENGE'].includes(k));const mode=k===pointer?fault.set:fault.claimSet;if(k===pointer)calls.sets++;else calls.claimSets++;if(mode==='before')throw Error('set failed');values[k]=v;if(mode==='after')throw Error('ambiguous');},setProperties:o=>Object.assign(values,o)};
 const folder=resource({getId:()=>folderId,createFile:(name,raw,mime)=>{
  assert.match(name,/^unified-(?:journal|bootstrap-(?:index|chunk))-[a-f0-9-]{36}\.json$/);assert.equal(mime,'application/json');
  if(fault.create)throw Error('quota');
  const fileId='f'+(++calls.allocated),file=resource({name,raw,getId:()=>fileId,getName:()=>file.name,getBlob:()=>({getDataAsString:()=>file.raw}),
   getParents:()=>{let used=false;return {hasNext:()=>!used,next:()=>{used=true;return {getId:()=>file.parent};}};},
   parent:folderId,setTrashed:()=>assert.fail('never trash any file')});
  if(fault.filePrivate)file.getSharingAccess=()=> 'ANYONE';
  if(fault.fileName)file.name='wrong';
  if(fault.fileParent)file.parent='other';
  if(fault.fileRead)file.raw+=' ';
  files.set(fileId,file);return file;
 }});
 let held=false;
 const context=vm.createContext({ContentService:{MimeType:{JSON:'json'},createTextOutput:s=>({setMimeType:()=>JSON.parse(s)})},PropertiesService:{getScriptProperties:()=>props},
  ScriptApp:{getScriptId:()=>fault.project??stage,getService:()=>({getUrl:()=>fault.deploymentUrl??'https://script.google.com/macros/s/synthetic-deployment/exec'})},DriveApp:{Access:{PRIVATE:'PRIVATE'},getFolderById:id=>{calls.folderReads++;assert.equal(id,folderId);return folder;},getFileById:id=>files.get(id)},
  Utilities:{getUuid:randomUUID,base64DecodeWebSafe:s=>[...Buffer.from(s,'base64url')].map(x=>x>127?x-256:x),base64EncodeWebSafe:bytes=>Buffer.from(bytes.map(x=>x&255)).toString('base64url'),DigestAlgorithm:{SHA_256:'sha'},Charset:{UTF_8:'UTF-8'},computeDigest:(_,s)=>[...createHash('sha256').update(s).digest()].map(x=>x>127?x-256:x)},
  LockService:{getScriptLock:()=>{let own=false;return {tryLock:()=>{fault.beforeLock?.();if(fault.busy||held)return false;held=own=true;return true;},hasLock:()=>own,releaseLock:()=>{assert.equal(own,true);held=own=false;calls.released++;}};}}});
 for(const s of sources)new vm.Script(s.source,{filename:process.cwd()+'/'+s.name}).runInContext(context);
 const normalize=b=>JSON.parse(JSON.stringify(context.validate_(b))),model=createJournalModel(normalize);
 const snapshot=(records=[],tombstones=[])=>({generation,records,tombstones,complete:true});
 const post=(action,fields={},auth={key,owner:ownerId})=>context.doPost({postData:{contents:JSON.stringify({action,generation,...auth,...fields})}});
 const claim=(owner=ownerId)=>post('journal_claim',{owner});
 const init=(records=[],tombstones=[])=>{const got=claim();return got.ok?post('journal_init',{snapshot:snapshot(records,tombstones)}):got;};
 const publish=(head,n,text,number=n,evictId=null)=>({generation,opId:opId(number),expectedSeq:head.state.seq,expectedDigest:head.digest,type:'publish',id:id(n),board:board(text),evictId});
 const cmd=(head,type,n,number,extra)=>({generation,opId:opId(number),expectedSeq:head.state.seq,expectedDigest:head.digest,type,id:id(n),...extra});
 const record=(n,order)=>{const b=normalize(board('fixture'+n));return {id:id(n),contentId:hash(b),version:1,order,inserted:false,board:b};};
 const project=(head,op)=>{const r=model.apply(head,op);assert.equal(r.ok,true,JSON.stringify(r));return {r,response:post('journal_project',{op,receipt:r.receipt,digest:r.envelope.digest})};};
 const file=()=>files.get(JSON.parse(values[pointer]).fileId);
 return {values,calls,files,fault,folder,context,model,post,init,claim,snapshot,publish,cmd,record,project,file};
}
async function mockGas(){
 const gas=gasFixture(),state={hold:false,loseResponse:false,loseReleaseResponse:false,loseBootstrap:null,waiters:[],requests:[]};
 const remote=createServer(async(req,res)=>{
  let raw='';for await(const buf of req)raw+=buf;
  const body=JSON.parse(raw);state.requests.push(body);
  if(body.action==='journal_projection_challenge'&&state.projectionUnavailable)return res.writeHead(503).end('{}');
  if(body.action==='journal_project'&&state.hold)await new Promise(resolve=>state.waiters.push(resolve));
  const result=gas.context.doPost({postData:{contents:raw}});
  if(body.action==='journal_project'&&state.loseResponse){state.loseResponse=false;return res.destroy();}
  if(body.action==='journal_release'&&state.loseReleaseResponse){state.loseReleaseResponse=false;return res.destroy();}
  if(body.action===state.loseBootstrap){state.loseBootstrap=null;return res.destroy();}
  if(!res.destroyed)res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
 });
 const port=await listen(remote);
 return {state,gas,url:'http://127.0.0.1:'+port,
  release(){state.hold=false;for(const resolve of state.waiters.splice(0))resolve();},
  async close(){this.release();remote.closeAllConnections();await new Promise(resolve=>remote.close(resolve));}
 };
}
async function fixture(t,{primed=false,configPatch={},envPatch={},remotePatch={},directoryPrefix='whiteboard-unified-',configFactory}={}){
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),directoryPrefix));
 const gas=await mockGas();if(primed)gas.state.confirmed=structuredClone(genesis);Object.assign(gas.state,remotePatch);
 const configPath=path.join(directory,'config.json'),listenPort=await freePort();
 let proc=null,logs='';
 const url='http://127.0.0.1:'+listenPort;
 const body={mode:'synthetic-local',generation,key,viewToken,endpoint:gas.url,directory,listenPort,bootstrap:snapshot,...configPatch,...configFactory?.(directory)};
 const http=(payload)=>localFetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}).then(r=>r.json());
 const api=(action,extra={})=>http({action,token:viewToken,...(['synthetic-witnessed','synthetic-witnessed-projection'].includes(body.mode)||body.cutoverProof?.policy==='two-system-async'?{generation}:{}),...extra});
 function launch({bootstrap=true,initialize=bootstrap,release=false,overrides={},extraEnv={}}={}){
  const config={...body,...overrides};if(!bootstrap)delete config.bootstrap;
  fs.writeFileSync(configPath,JSON.stringify(config),{mode:0o600});
  logs='';
  proc=spawn(process.execPath,[serverFile,configPath,...(initialize?['--initialize']:release?['--release']:[])],{
    env:{PATH:process.env.PATH,HOME:directory,WHITEBOARD_UNIFIED_TEST:'1',...envPatch,...extraEnv},stdio:['ignore','pipe','pipe'],
  });
  proc.stdout.on('data',b=>logs+=b);proc.stderr.on('data',b=>logs+=b);
  return proc;
 }
 async function ready(){
  await eventually(async()=>{
   if(proc.exitCode!==null)assert.fail('adapter exited: '+logs);
   const r=await api('read_view');return r.ok;
  },'adapter startup '+logs);
 }
 async function stop(){
  if(proc&&proc.exitCode===null&&proc.signalCode===null){
   const exit=once(proc,'exit');proc.kill('SIGTERM');
   const killed=await Promise.race([exit.then(()=>true),sleep(3000).then(()=>false)]);
   if(!killed){proc.kill('SIGKILL');await exit;}
  }
  proc=null;
 }
 const f={directory,gas,url,api,http,launch,ready,stop,config:body,
  readDisk:()=>JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8')).data,
  logs:()=>logs};
 t.after(async()=>{await stop();await gas.close();fs.rmSync(directory,{recursive:true,force:true});});
 return f;
}
async function sse(f,t,gen){
 const abort=new AbortController();
 t.after(()=>abort.abort());
 const response=await localFetch(f.url+'/events?t='+viewToken+(gen?'&g='+gen:''),{signal:abort.signal});
 assert.equal(response.status,200);
 const reader=response.body.getReader(),decoder=new TextDecoder(),events=[];
 let buffer='';
 void (async()=>{
  try{
   for(;;){
    const {done,value}=await reader.read();if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    let i;while((i=buffer.indexOf('\n\n'))>=0){
     const frame=buffer.slice(0,i);buffer=buffer.slice(i+2);
     const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');
     if(data)events.push({value:JSON.parse(data),disk:f.readDisk()});
    }
   }
  }catch(e){if(!abort.signal.aborted)events.push({error:e.message});}
 })();
 return {events,abort:()=>abort.abort()};
}
function checkError(r,error){assert.equal(r.ok,false);if(error)assert.equal(r.error,error);}
async function apply(f,head,op){
 const expected=model.apply(head,op);
 assert.equal(expected.ok,true,JSON.stringify(expected));
 const actual=await f.api('journal_apply',{op});
 assert.equal(actual.ok,true,JSON.stringify(actual));
 assert.deepEqual(actual.receipt,expected.receipt);assert.equal(actual.committedDigest,expected.envelope.digest);
 assert.equal(actual.digest,expected.envelope.digest);assert.equal(actual.seq,expected.envelope.state.seq);
 assert.equal(actual.latestId,latestId(expected.envelope));return expected.envelope;
}

test('actual GAS doPost and real unified distribution HTTP: durable local commit, exact async receipts, and authenticated fallback replay',async t=>{
 const f=await fixture(t),gas=f.gas.gas;
 f.launch();await f.ready();
 const init=gas.post('journal_read');assert.equal(init.ok,true);assert.deepEqual(init.confirmed,genesis);
 const realOwner=JSON.parse(fs.readFileSync(path.join(f.directory,'owner.json'),'utf8')).owner;
 assert.equal(init.claimed,true);assert.equal(init.claimedOwner,null);
 assert.equal(gas.post('journal_read',{owner:realOwner}).claimedOwner,realOwner);
 assert.equal(gas.post('journal_claim',{owner:ownerId}).error,'writer already claimed');
 f.gas.state.hold=true;f.gas.state.loseResponse=true;
 const first=await apply(f,genesis,publish(genesis,1,'distribution first'));
 assert.equal((await f.api('read_view')).latestId,id(1));
 assert.equal(f.readDisk().ackedSeq,0);
 await eventually(()=>f.gas.state.requests.some(r=>r.action==='journal_project'),'held projection');
 assert.deepEqual(gas.post('journal_read').confirmed,genesis);
 f.gas.release();
 // Projection commits despite the first lost reply; exact retry must settle.
 await eventually(()=>f.readDisk().ackedSeq===1,'exact retry after actual GAS commit');
 assert.deepEqual(gas.post('journal_read').confirmed,first);
 const projectCalls=f.gas.state.requests.filter(r=>r.action==='journal_project');
 assert.ok(projectCalls.length>=2);assert.deepEqual(projectCalls[0],projectCalls[1]);
 await f.stop();
 const queued=publish(first,2,'offline fallback');
 let remote=gas.post('journal_read');const accepted=gas.post('journal_pending_accept',{op:queued,expectedRevision:remote.revision},{token});
 assert.equal(accepted.ok,true);assert.equal(accepted.pending,true);assert.equal(accepted.latestId,id(1));assert.equal(accepted.preview.latestId,id(2));
 const pendingHead=result(model.apply(first,queued));
 const edited=command(pendingHead,'edit',id(2),3,{board:board('offline edit'),expectedVersion:1});
 const acceptedEdit=gas.post('journal_pending_accept',{op:edited,expectedRevision:accepted.revision},{token});
 assert.equal(acceptedEdit.ok,true);assert.equal(acceptedEdit.preview.latestId,id(2));
 assert.deepEqual(gas.post('journal_read').pending,[queued,edited]);
 f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.readDisk().ackedSeq===3&&gas.post('journal_read').pendingCount===0,'actual fallback projection FIFO');
 const final=result(model.apply(pendingHead,edited));
 remote=gas.post('journal_read');
 assert.deepEqual(remote.confirmed,final);
 assert.equal((await f.api('read_view')).latestId,id(2));
 assert.equal((await f.api('history_get',{id:id(2)})).entry.board.objects[0].text,'offline edit');
 assert.deepEqual((await f.api('history_list')).orderedIds,[id(1),id(2)]);
 assert.equal(gas.values.board_meta,undefined);assert.equal(gas.values.whiteboard_history_index,undefined);
 assert.ok(f.gas.state.requests.every(req=>req.key===key&&req.generation===generation&&req.owner===realOwner));
 await f.stop();assert.equal(gas.post('journal_read',{owner:realOwner}).claimedOwner,realOwner);
 f.gas.state.loseReleaseResponse=true;
 const ambiguous=f.launch({bootstrap:false,release:true}),[ambiguousCode]=await once(ambiguous,'exit');
 assert.notEqual(ambiguousCode,0,f.logs());
 assert.equal(gas.post('journal_read',{owner:realOwner}).claimed,false);
 const release=f.launch({bootstrap:false,release:true}),[released]=await once(release,'exit');
 assert.equal(released,0,f.logs());
 assert.equal(gas.post('journal_read',{owner:realOwner}).claimed,false);
 const restart=f.launch({bootstrap:false}),[refused]=await once(restart,'exit');
 assert.notEqual(refused,0,f.logs());
 assert.equal(gas.post('journal_read',{owner:realOwner}).claimed,false);
});

test('actual GAS chunked bootstrap crosses a 564k snapshot and lost replies; exact same owner resumes before any local manifest',async t=>{
 const records=Array.from({length:16},(_,i)=>{
  const b=normalize({schema:1,demo:true,objects:[{id:'img',type:'image',x:0,y:0,w:100,h:20,text:'synthetic 🗺️ '+i,src:'data:image/png;base64,'+'A'.repeat(36000)}]});
  return {id:id(i+1),contentId:hash(b),version:1,order:i+1,inserted:false,board:b};
 });
 const big={generation,records,tombstones:[{id:id(9999),kind:'legacy',marker:'synthetic-deleted'}],complete:true};
 assert.ok(Buffer.byteLength(JSON.stringify(big))>564443);
 const expected=model.initialize(big).envelope,f=await fixture(t,{configPatch:{bootstrap:big}}),gas=f.gas.gas;
 const manifest=path.join(f.directory,'manifest.json'),ownerFile=path.join(f.directory,'owner.json');
 let owner;
 for(const stage of ['journal_bootstrap_begin','journal_bootstrap_chunk','journal_bootstrap_seal']){
  f.gas.state.loseBootstrap=stage;
  const p=f.launch(),[code]=await once(p,'exit');assert.notEqual(code,0,f.logs());
  assert.equal(fs.existsSync(manifest),false);assert.equal(fs.existsSync(path.join(f.directory,'writer.lock')),false);
  const currentOwner=JSON.parse(fs.readFileSync(ownerFile,'utf8')).owner;
  if(owner)assert.equal(currentOwner,owner);else owner=currentOwner;
  assert.equal(gas.post('journal_claim',{owner:ownerId}).error,'writer already claimed');
  if(stage!=='journal_bootstrap_seal'){
   assert.equal(gas.values[pointer],undefined);assert.equal(gas.post('journal_read',{owner}).error,'journal not initialized');
   assert.equal(gas.post('journal_init',{snapshot,owner}).error,'bootstrap in progress');
  }else assert.deepEqual(gas.post('journal_read',{owner}).confirmed,expected);
  await assert.rejects(f.api('read_view')); // no serving until exact seal/readback
 }
 f.launch();await f.ready();assert.deepEqual(f.readDisk().head,expected);assert.equal(f.readDisk().ackedSeq,0);
 assert.deepEqual(gas.post('journal_read',{owner}).confirmed,expected);
 const listed=await f.api('history_list');assert.deepEqual(listed.orderedIds,records.map(r=>r.id));
 assert.equal((await f.api('read_view')).latestId,records.at(-1).id);
 const calls=f.gas.state.requests.filter(r=>r.action.startsWith('journal_bootstrap_'));
 assert.ok(calls.every(r=>r.owner===owner&&r.generation===generation&&r.expectedDigest===expected.digest&&JSON.stringify(r).length<=220000));
 const firstChunks=calls.filter(r=>r.action==='journal_bootstrap_chunk'&&r.index===0);assert.ok(firstChunks.length>=2);assert.deepEqual(firstChunks[0],firstChunks[1]);
 assert.equal(f.gas.state.requests.filter(r=>r.action==='journal_init').length,0);
 assert.equal(gas.values.whiteboard_history_index,undefined);assert.equal(gas.values.board_meta,undefined);assert.ok(gas.values[uploadKey]);
 await f.stop();f.launch({bootstrap:false});await f.ready();assert.deepEqual(f.readDisk().head,expected);
 assert.equal(JSON.parse(fs.readFileSync(ownerFile,'utf8')).owner,owner);
});

test('actual GAS/daemon cutover rehearsal: explicit fenced preparation cannot serve; active preclaim and directory proof alone admit exact unified state',async t=>{
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-cutover-rehearsal-',envPatch:{WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL:'1'}}),g=f.gas.gas;
 const owner=ownerId,boardRows=Array.from({length:3},(_,i)=>{
  const b=normalize({schema:1,demo:true,objects:[{id:'img',type:'image',x:0,y:0,w:100,h:20,text:'rehearsal '+i,src:'data:image/png;base64,'+'A'.repeat(80000)}]});
  return {id:id(i+1),contentId:hash(b),version:1,order:100+i,inserted:false,board:b};
 });
 const boot={generation,records:boardRows,tombstones:[{id:id(999),kind:'legacy',marker:'synthetic tombstone'}],complete:true};
 assert.ok(JSON.stringify(boot).length>220000);
 const canonical=model.initialize(boot).envelope,legacyCaptureDigest=hash({synthetic:true}),capture={complete:true,legacyDigest:legacyCaptureDigest,canonicalDigest:canonical.digest};
 const checkpoint={generation,owner,seq:0,digest:canonical.digest};
 const p={generation,owner,legacyRevisionBase:1000,stableIdAware:true,writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,f.directory),captures:[capture,structuredClone(capture)],externalCheckpoint:checkpoint,distributorCheckpoint:structuredClone(checkpoint),queues:{inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0},
  ...Object.fromEntries(['privateStorage','separateStorage','separateKey','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts'].map(k=>[k,true]))};
 const privateProof={expectedOwner:owner,proofDigest:hash(p),legacyCaptureDigest,genesisDigest:canonical.digest,legacyRevisionBase:1000,writerDirectoryDigest:p.writerDirectoryDigest};
 const oldBoard=normalize(board('old raw baseline must not reappear'));
 g.values.board_meta=JSON.stringify({rev:'999',chunks:1});g.values.board_chunk_0=JSON.stringify(oldBoard);
 g.values.UNIFIED_CUTOVER_REHEARSAL='true';g.values[cutoverProof]=JSON.stringify(p);
 Object.assign(f.config,{mode:'synthetic-cutover-rehearsal',cutoverProof:privateProof,bootstrap:boot});
 const manifest=path.join(f.directory,'manifest.json'),ownerFile=path.join(f.directory,'owner.json');
 const read=()=>g.post('journal_cutover_read',{owner});
 const transition=(expectedPhase,targetPhase)=>g.post('journal_cutover_transition',{owner,expectedPhase,targetPhase,expectedProofDigest:privateProof.proofDigest});
 const noListener=async()=>assert.rejects(f.api('read_view'));
 const failStart=async options=>{const proc=f.launch(options),[code]=await once(proc,'exit');assert.notEqual(code,0,f.logs());await noListener();};
 assert.equal(g.claim(owner).ok,true);assert.equal(read().phase,'legacy');
 await failStart();assert.equal(fs.existsSync(ownerFile),false);
 assert.equal(transition('legacy','prepared').phase,'prepared');await failStart();assert.equal(fs.existsSync(manifest),false);
 assert.equal(transition('prepared','fenced').phase,'fenced');await failStart({extraEnv:{WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL:'0'}});assert.equal(fs.existsSync(ownerFile),false);
 const other=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-unified-cutover-rehearsal-'));
 t.after(()=>fs.rmSync(other,{recursive:true,force:true}));
 await failStart({overrides:{directory:other}});assert.equal(fs.existsSync(path.join(other,'owner.json')),false);
 await failStart({overrides:{cutoverProof:{...privateProof,proofDigest:id(888)}}});assert.equal(fs.existsSync(ownerFile),false);
 const prep=f.launch(),[prepared]=await once(prep,'exit');assert.equal(prepared,0,f.logs());assert.match(f.logs(),/listener disabled/);await noListener();
 assert.equal(JSON.parse(fs.readFileSync(ownerFile,'utf8')).owner,owner);assert.deepEqual(f.readDisk().head,canonical);assert.deepEqual(g.post('journal_read',{owner}).confirmed,canonical);
 assert.equal(g.post('journal_read',{owner}).mode,'staging-cutover-rehearsal');assert.equal(g.post('read_view',{}, {token}).board.objects[0].text,oldBoard.objects[0].text);
 assert.equal(g.post('journal_pending_accept',{op:publish(canonical,7,'blocked'),expectedRevision:0},{token}).error,'cutover not active');
 await failStart({bootstrap:false}); // proof fenced, no listener
 const savedProof=f.config.cutoverProof;delete f.config.cutoverProof;f.config.mode='synthetic-local';
 await failStart({bootstrap:false}); // same owner/manifest, old protocol still refuses
 f.config.mode='synthetic-cutover-rehearsal';f.config.cutoverProof=savedProof;
 assert.equal(transition('fenced','active').phase,'active');
 f.launch({bootstrap:false});await f.ready();assert.equal((await f.api('read_view')).latestId,boardRows.at(-1).id);
 const competing=spawn(process.execPath,[serverFile,path.join(f.directory,'config.json')],{env:{PATH:process.env.PATH,HOME:f.directory,WHITEBOARD_UNIFIED_TEST:'1',WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL:'1'},stdio:'ignore'});const [competingCode]=await once(competing,'exit');assert.notEqual(competingCode,0);assert.equal((await f.api('read_view')).latestId,boardRows.at(-1).id);
 assert.equal(g.post('read_view',{}, {token}).id,boardRows.at(-1).id);
 const op=publish(canonical,7,'new unified only'),next=await apply(f,canonical,op);
 await eventually(()=>f.readDisk().ackedSeq===1,'rehearsal actual project');
 assert.deepEqual(g.post('journal_read',{owner}).confirmed,next);
 assert.equal(g.post('read_view',{}, {token}).board.objects[0].text,'new unified only');
 assert.equal(g.post('history_list',{}, {token}).entries[0].id,id(7));
 assert.equal(g.post('fallback_get',{}, {token}).pending,null);
 assert.equal(g.post('write_view',{board:oldBoard},{token}).error,'legacy writer fenced');
 assert.equal(transition('active','legacy').error,'invalid cutover transition');
 await f.stop();f.launch({bootstrap:false});await f.ready();assert.deepEqual(f.readDisk().head,next);
 await f.stop();const original=g.values[cutoverProof];g.values[cutoverProof]=JSON.stringify({...p,completeTombstones:false});
 assert.equal(g.post('read_view',{}, {token}).ok,false);await failStart({bootstrap:false});g.values[cutoverProof]=original;
 assert.equal(g.values.board_chunk_0,JSON.stringify(oldBoard));assert.equal(g.values.whiteboard_history_index,undefined);
 assert.ok(f.gas.state.requests.filter(r=>r.action==='journal_bootstrap_chunk').length>0);
 assert.ok(!f.gas.state.requests.some(r=>['write_view','history_put','fallback_ack','journal_claim'].includes(r.action)));
});

test('actual GAS-issued one-use nonce and independent RSA witness round trip remains frozen, with matching authenticated transport scope',async t=>{
 const scope=id(4000),owner=ownerId,productionKey='synthetic-production-admission-only'.repeat(2),clientToken='synthetic-independent-witness'.repeat(2);
 const pair=generateKeyPairSync('rsa',{modulusLength:2048}),pub=pair.publicKey.export({format:'jwk'}),jwk={e:pub.e,kty:'RSA',n:pub.n},kid=witnessKeyId(jwk);
 const expected={scope,generation,owner,hostDigest:id(21),writerDirectoryDigest:id(22),proofDigest:id(23),legacyCaptureDigest:id(24),genesisDigest:genesis.digest,legacyRevisionBase:1000,phase:'fenced',checkpoint:{seq:0,digest:genesis.digest}};
 const g=gasFixture({values:{TRANSPORT_SCOPE:scope,UNIFIED_JOURNAL_ENV:'production',UNIFIED_PRODUCTION_GATE:'true',UNIFIED_PRODUCTION_SCRIPT_ID:stage,UNIFIED_PRODUCTION_KEY:productionKey,UNIFIED_PRODUCTION_EXPECTED:JSON.stringify(expected),UNIFIED_PRODUCTION_WITNESS_JWK:JSON.stringify(jwk)}});
 const auth={key:productionKey,owner},reply=g.post('journal_production_challenge',{},auth);assert.equal(reply.ok,true);assert.equal(reply.activationAllowed,false);assert.equal(reply.generation,generation);assert.equal(reply.owner,owner);
 const challenge={nonce:reply.nonce,issuedAt:reply.issuedAt};
 const witness=createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,'Bearer '+clientToken);let raw='';for await(const b of req)raw+=b;const body=JSON.parse(raw);
  assert.equal(body.action,'attest_cutover');assert.equal(body.nonce,challenge.nonce);assert.equal(body.issuedAt,challenge.issuedAt);
  assert.equal(body.hostDigest,expected.hostDigest);assert.deepEqual(body.checkpoint,expected.checkpoint);
  assert.equal(Object.hasOwn(body,'legacyWriterStopped'),false);
  const payload={version:1,purpose:'cutover-admission',audience:'whiteboard-production',nonce:challenge.nonce,iat:Date.now(),exp:Date.now()+30000,...expected,
   ...Object.fromEntries(['legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts','exclusiveOwner','independentHighWater'].map(k=>[k,true])),
   queues:{inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0}};
  const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),message=b64({alg:'RS256',typ:'whiteboard-witness+jws',kid})+'.'+b64(payload);
  const attestation=message+'.'+sign('sha256',Buffer.from(message),pair.privateKey).toString('base64url');
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({ok:true,attestation}));
 });
 const port=await listen(witness);t.after(()=>{witness.closeAllConnections();return new Promise(r=>witness.close(r));});
 const transport=createWitnessClient({endpoint:'http://127.0.0.1:'+port,jwk,keyId:kid,clientToken,mode:'synthetic-witness'});
 const signed=await transport('cutover-admission',expected,challenge);assert.equal(signed.verified,true);assert.equal(signed.activationAllowed,false);
 const admitted=g.post('journal_production_admission',{attestation:signed.attestation},auth);
 assert.deepEqual(admitted,{ok:true,verified:true,mode:'frozen',activationAllowed:false,generation,owner,checkpoint:expected.checkpoint});
 assert.equal(g.post('journal_production_admission',{attestation:signed.attestation},auth).error,'production challenge unavailable');
 assert.equal(g.values[pointer],undefined);assert.equal(g.values[claimKey],undefined);
 assert.deepEqual(g.post('transport_mode',{}, {token}),{ok:true,mode:'frozen',generation:null,scope});
 assert.equal(g.post('transport_mode',{}, {token:'wrong'}).ok,false);assert.equal(g.post('write_view',{board:normalize(board('blocked'))},{token}).ok,false);
 assert.equal(g.post('journal_init',{snapshot},auth).ok,false);
 const f=await fixture(t,{configPatch:{transportScope:scope}});f.gas.gas.values.TRANSPORT_SCOPE=scope;
 f.launch();await eventually(async()=>{try{return (await f.api('transport_mode')).ok;}catch{return false;}},'unified transport capability');
 const expectedMode={ok:true,mode:'unified',generation,scope};
 assert.deepEqual(await f.api('transport_mode'),expectedMode);assert.deepEqual(f.gas.gas.post('transport_mode',{}, {token}),expectedMode);
 assert.equal((await f.api('journal_read_view')).error,'generation mismatch');
 assert.equal((await f.api('journal_read_view',{generation})).generation,generation);
});

test('actual GAS doPost + actual witnessed daemon rejects all visibility before independent signature',async t=>{
 const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),kid=witnessKeyId(jwk),clientToken='synthetic-cross-witness-token-0123456789',owner=ownerId,scope=id(4020);
 let high={seq:0,digest:genesis.digest},accepted=null,release=null,entered=false,identity;
 const witness=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;const {action,nonce,issuedAt,...expected}=JSON.parse(raw);
  const refuse=()=>res.writeHead(409).end('{}');
  if(req.headers.authorization!=='Bearer '+clientToken||!identity||!Object.keys(identity).every(k=>expected[k]===identity[k]))return refuse();
  let purpose;
  if(action==='attest_checkpoint'){
   purpose='checkpoint-read';if(hash(high)!==hash(expected.checkpoint))return refuse();
  }else if(action==='attest_commit'){
   purpose='commit';
   if(hash(expected.previous)!==hash(high))return refuse();
   accepted=structuredClone(expected);high=expected.checkpoint;entered=true;await new Promise(r=>release=r);
  }else return refuse();
  const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const message=b64({alg:'RS256',typ:'whiteboard-witness+jws',kid})+'.'+b64({version:1,purpose,audience:'whiteboard-production',nonce,iat:issuedAt,exp:issuedAt+30000,...expected});
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({ok:true,attestation:message+'.'+sign('sha256',Buffer.from(message),kp.privateKey).toString('base64url')}));
 });
 const port=await listen(witness);t.after(async()=>{release?.();witness.closeAllConnections();await new Promise(r=>witness.close(r));});
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-witness-',envPatch:{WHITEBOARD_UNIFIED_WITNESS_TEST:'1'},configFactory:directory=>({mode:'synthetic-witnessed',transportScope:scope,witnessGenesis:genesis.digest,witnessIdentity:(identity={scope,generation,owner,hostDigest:id(31),writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,directory),proofDigest:id(32)}),witness:{mode:'synthetic-witness',endpoint:'http://127.0.0.1:'+port,jwk,keyId:kid,clientToken}})});
 f.launch();await f.ready();const g=f.gas.gas;
 const p=publish(genesis,800,'synthetic witnessed actual GAS'),e=result(model.apply(genesis,p));
 let returned=false;const write=f.api('journal_apply',{op:p}).then(r=>{returned=true;return r;});
 await eventually(()=>entered,'external witness pending');assert.equal(returned,false);assert.equal(f.readDisk().head.digest,e.digest);
 assert.equal(g.post('journal_read').confirmed.digest,genesis.digest);assert.equal(f.gas.state.requests.filter(x=>x.action==='journal_project').length,0);
 assert.equal((await f.api('read_view')).ok,false);assert.equal((await f.api('transport_mode')).mode,'frozen');
 release();assert.equal((await write).ok,true);
 await eventually(()=>g.post('journal_read').confirmed.digest===e.digest,'actual GAS confirmed');
 assert.equal(accepted.opId,p.opId);assert.equal(f.gas.state.requests.filter(x=>x.action==='journal_project').length,1);
});

test('actual daemon + actual GAS projection gate + durable independent authority: delayed historical membership, invalid proof, restarts and exact retry',async t=>{
 const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),kid=witnessKeyId(jwk),clientToken='synthetic-durable-cross-authority-token-0123456789',owner=ownerId,scope=id(4030);
 let identity;
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-witness-authority-')),authorities=[];
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-witness-projection-',envPatch:{WHITEBOARD_UNIFIED_WITNESS_TEST:'1'},configFactory:dir=>({mode:'synthetic-witnessed-projection',transportScope:scope,witnessGenesis:genesis.digest,witnessIdentity:(identity={scope,generation,owner,hostDigest:id(41),writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,dir),proofDigest:id(42)})})});
 async function authority(anchor,initialize){const a=await openSyntheticWitnessAuthority({mode:'synthetic-witness-authority',directory,identity,genesis:{seq:0,digest:genesis.digest},anchor,initialize,privateKey:kp.privateKey,keyId:kid,clientToken});authorities.push(a);return a;}
 const zero={seq:0,digest:genesis.digest};let a=await authority(zero,true);
 t.after(async()=>{for(const a of authorities.reverse())await a.close();fs.rmSync(directory,{recursive:true,force:true});});
 const witnessConfig=()=>({mode:'synthetic-witness',endpoint:a.endpoint,jwk,keyId:kid,clientToken});
 const g=f.gas.gas;
 Object.assign(g.values,{UNIFIED_PROJECTION_WITNESS_TEST:'true',UNIFIED_PROJECTION_WITNESS_IDENTITY:JSON.stringify(identity),UNIFIED_PROJECTION_WITNESS_JWK:JSON.stringify(jwk),UNIFIED_PROJECTION_WITNESS_GENESIS:genesis.digest,TRANSPORT_SCOPE:scope});
 f.gas.state.projectionUnavailable=true;
 f.launch({overrides:{witness:witnessConfig()}});await f.ready();
 assert.equal(g.post('journal_read').mode,'staging-synthetic-witnessed');
 const p1=publish(genesis,900,'first delayed projection'),e1=result(model.apply(genesis,p1)),p2=publish(e1,901,'second before GAS'),e2=result(model.apply(e1,p2));
 assert.equal((await f.api('journal_apply',{op:p1})).ok,true);
 await eventually(async()=> (await f.api('journal_apply',{op:p2})).ok,'second independent commit while GAS offline');
 assert.equal(a.status().checkpoint.digest,e2.digest);assert.equal(a.status().rows,2);
 assert.equal(g.post('journal_read').confirmed.digest,genesis.digest);
 assert.equal((await f.api('read_view')).digest,e2.digest);
 const rows=f.readDisk().journal,first=rows[0],second=rows[1];
 const args={op:first.op,receipt:first.receipt,digest:first.digest};
 assert.equal(g.post('journal_project',args).ok,false);
 const challenge=g.post('journal_projection_challenge',args);assert.equal(challenge.ok,true);
 const client=createWitnessClient(witnessConfig()),issued={nonce:challenge.nonce,issuedAt:challenge.issuedAt};
 const expected=r=>({...identity,previous:{seq:r.op.expectedSeq,digest:r.op.expectedDigest},checkpoint:{seq:r.receipt.seq,digest:r.digest},opId:r.op.opId});
 const wrong=await client('projection',expected(second),issued);
 assert.equal(g.post('journal_project',{...args,attestation:wrong.attestation}).ok,false);
 const correct=await client('projection',expected(first),issued);
 assert.equal(g.post('journal_project',{...args,attestation:correct.attestation+'.'}).ok,false);
 await assert.rejects(client('projection',{...expected(first),opId:opId(999)},issued));
 assert.equal(g.post('journal_read').confirmed.digest,genesis.digest);
 // Restart both services, keeping the same exact durable authority anchor.
 // First GAS projection response is deliberately lost after the actual
 // GAS pointer advances; its fresh challenge exact retry may not duplicate.
 const high=a.status().checkpoint;await f.stop();await a.close();a=await authority(high,false);
 f.gas.state.projectionUnavailable=false;f.gas.state.loseResponse=true;
 f.launch({bootstrap:false,overrides:{witness:witnessConfig()}});await f.ready();
 await eventually(()=>g.post('journal_read').confirmed.digest===e2.digest,'both historical GAS projections',15000);
 await eventually(()=>f.readDisk().ackedSeq===2,'exact local ACK recovery',10000);
 assert.equal(a.status().rows,2);assert.equal(g.post('journal_read').confirmed.state.seq,2);
 const delivered=f.gas.state.requests.filter(x=>x.action==='journal_project');
 assert.ok(delivered.length>=3);assert.equal(delivered.every(x=>typeof x.attestation==='string'),true);
 assert.equal(delivered.filter(x=>x.op.opId===p1.opId).length,2);
 assert.equal(delivered.filter(x=>x.op.opId===p2.opId).length,1);
 assert.equal((await f.api('journal_apply',{op:p1})).duplicate,true);
 assert.equal(a.status().rows,2);assert.equal((await f.api('read_view')).digest,e2.digest);
});

test('projection daemon rejects ordinary synthetic GAS endpoint before local or remote claim',async t=>{
 const kp=generateKeyPairSync('rsa',{modulusLength:2048}),jwk=kp.publicKey.export({format:'jwk'}),kid=witnessKeyId(jwk),clientToken='synthetic-wrong-endpoint-check-0123456789',owner=ownerId,scope=id(4040);
 let identity;
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-witness-projection-',envPatch:{WHITEBOARD_UNIFIED_WITNESS_TEST:'1'},configFactory:dir=>({mode:'synthetic-witnessed-projection',transportScope:scope,witnessGenesis:genesis.digest,witnessIdentity:(identity={scope,generation,owner,hostDigest:id(51),writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,dir),proofDigest:id(52)})})});
 const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'whiteboard-witness-authority-')),zero={seq:0,digest:genesis.digest};
 const a=await openSyntheticWitnessAuthority({mode:'synthetic-witness-authority',directory,identity,genesis:zero,anchor:zero,initialize:true,privateKey:kp.privateKey,keyId:kid,clientToken});
 t.after(async()=>{await a.close();fs.rmSync(directory,{recursive:true,force:true});});
 const before=structuredClone(f.gas.gas.values);
 const proc=f.launch({overrides:{witness:{mode:'synthetic-witness',endpoint:a.endpoint,jwk,keyId:kid,clientToken}}});await once(proc,'exit');
 assert.notEqual(proc.exitCode,0);assert.match(f.logs(),/startup refused/);
 assert.deepEqual(f.gas.state.requests.map(r=>r.action),['journal_projection_probe']);
 assert.deepEqual(f.gas.gas.values,before);assert.equal(f.gas.gas.calls.allocated,0);
 assert.equal(fs.existsSync(path.join(f.directory,'owner.json')),false);assert.equal(fs.existsSync(path.join(f.directory,'manifest.json')),false);
 assert.equal(a.status().rows,0);
});

test('two-system abrupt stop: process lock releases and GAS FIFO is restored automatically',async t=>{
 const f=await fixture(t),gas=f.gas.gas;
 const child=f.launch();await f.ready();
 const first=await apply(f,genesis,publish(genesis,1,'before power loss'));
 await eventually(()=>f.readDisk().ackedSeq===1,'initial projection');
 // Probe a duplicate live writer: the persistent inode is held by the first process.
 const configPath=path.join(f.directory,'duplicate-config.json');
 const {bootstrap,...copy}=f.config;fs.writeFileSync(configPath,JSON.stringify({...copy,listenPort:await freePort()}),{mode:0o600});
 const second=spawn(process.execPath,[serverFile,configPath],{env:{PATH:process.env.PATH,HOME:f.directory,WHITEBOARD_UNIFIED_TEST:'1'},stdio:['ignore','ignore','ignore']});
 const [duplicateCode]=await once(second,'exit');assert.notEqual(duplicateCode,0);
 const exited=once(child,'exit');child.kill('SIGKILL');const [,signal]=await exited;assert.equal(signal,'SIGKILL');
 const r=gas.post('journal_read');const op=publish(first,2,'while distributor down');
 assert.equal(gas.post('journal_pending_accept',{op,expectedRevision:r.revision},{token}).ok,true);
 assert.equal(fs.existsSync(path.join(f.directory,'writer.lock')),true);
 f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.readDisk().ackedSeq===2&&gas.post('journal_read').pendingCount===0,'recovery from abrupt stop');
 const final=result(model.apply(first,op));assert.deepEqual(gas.post('journal_read').confirmed,final);
 assert.deepEqual((await f.api('history_list')).orderedIds,[id(1),id(2)]);
 assert.equal((await f.api('read_view')).latestId,id(2));
});


test('two-system abrupt stop: local pending operation survives while GAS is unavailable',async t=>{
 const f=await fixture(t),gas=f.gas.gas;const child=f.launch();await f.ready();
 gas.fault.busy=true;
 const first=await apply(f,genesis,publish(genesis,1,'local durable but not synced'));
 assert.equal(f.readDisk().ackedSeq,0);
 await eventually(()=>f.gas.state.requests.some(r=>r.action==='journal_project'),'projection attempted');
 const exited=once(child,'exit');child.kill('SIGKILL');await exited;
 gas.fault.busy=false;assert.deepEqual(gas.post('journal_read').confirmed,genesis);
 f.launch({bootstrap:false});await f.ready();
 await eventually(()=>f.readDisk().ackedSeq===1,'durable local queue replay');
 assert.deepEqual(gas.post('journal_read').confirmed,first);
 assert.deepEqual((await f.api('history_list')).orderedIds,[id(1)]);
});

test('two-system conflict: actual GAS retains offline draft without overwriting committed local history',async t=>{
 const f=await fixture(t),gas=f.gas.gas;f.launch();await f.ready();
 f.gas.state.hold=true;
 const first=await apply(f,genesis,publish(genesis,1,'local unprojected'));
 await eventually(()=>f.gas.state.requests.some(r=>r.action==='journal_project'),'projection held');
 const r=gas.post('journal_read');const op=publish(genesis,2,'stale fallback');
 assert.equal(gas.post('journal_pending_accept',{op,expectedRevision:r.revision},{token}).ok,true);
 f.gas.release();await eventually(()=>f.readDisk().ackedSeq===1,'local commit projected');
 await eventually(async()=> (await f.api('read_view')).blocked==='pending conflict','conflict visible');
 const remote=gas.post('journal_read');assert.deepEqual(remote.confirmed,first);assert.deepEqual(remote.pending,[op]);
 checkError(await f.api('journal_apply',{op:publish(first,3,'would hide conflict')}));
 assert.deepEqual((await f.api('history_list')).orderedIds,[id(1)]);
});

test('two-system admission: same GAS/distributor genesis, exact policy and scope, frozen old writes, no third service',async t=>{
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-cutover-rehearsal-',envPatch:{WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL:'1'}}),g=f.gas.gas;
 const owner=ownerId,scope=id(8000),b=normalize(board('legacy figure preserves ID'));
 const boot={generation,records:[{id:id(10),contentId:hash(b),version:1,order:10,inserted:false,board:b}],tombstones:[{id:id(999),kind:'legacy',marker:'old deletion'}],complete:true};
 const canonical=model.initialize(boot).envelope,legacyCaptureDigest=hash({synthetic:true}),capture={complete:true,legacyDigest:legacyCaptureDigest,canonicalDigest:canonical.digest};
 const checkpoint={generation,owner,seq:0,digest:canonical.digest};
 const p={policy:'two-system-async',scope,generation,owner,legacyRevisionBase:1000,stableIdAware:true,writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,f.directory),captures:[capture,structuredClone(capture)],gasCheckpoint:checkpoint,distributorCheckpoint:structuredClone(checkpoint),queues:{inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0},
  ...Object.fromEntries(['privateStorage','separateStorage','separateKey','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts'].map(k=>[k,true]))};
 const proof={policy:p.policy,scope,expectedOwner:owner,proofDigest:hash(p),legacyCaptureDigest,genesisDigest:canonical.digest,legacyRevisionBase:1000,writerDirectoryDigest:p.writerDirectoryDigest};
 g.values.TRANSPORT_SCOPE=scope;g.values.UNIFIED_CUTOVER_REHEARSAL='true';g.values[cutoverProof]=JSON.stringify(p);
 Object.assign(f.config,{mode:'synthetic-cutover-rehearsal',cutoverProof:proof,bootstrap:boot,transportScope:scope});
 const read=()=>g.post('journal_cutover_read',{owner});
 const mode=()=>g.post('transport_mode',{}, {token});
 const transition=(expectedPhase,targetPhase)=>g.post('journal_cutover_transition',{owner,expectedPhase,targetPhase,expectedProofDigest:proof.proofDigest});
 const failStart=async options=>{const proc=f.launch(options),[code]=await once(proc,'exit');assert.notEqual(code,0,f.logs());await assert.rejects(f.api('read_view'));};
 // Wrong scope, mixed checkpoint contracts, missing old-deployment fence, or mismatched captures cannot claim.
 for(const broken of [{...p,scope:id(44)},{...p,gasCheckpoint:{...checkpoint,digest:id(33)}},{...p,externalCheckpoint:checkpoint},{...p,oldDeploymentsFenced:false},{...p,captures:[capture,{...capture,legacyDigest:id(21)}]}]){
  g.values[cutoverProof]=JSON.stringify(broken);assert.equal(g.claim(owner).ok,false);assert.equal(mode().mode,'frozen');
 }
 g.values[cutoverProof]=JSON.stringify(p);assert.equal(g.claim(owner).ok,true);assert.equal(read().policy,p.policy);assert.equal(Object.hasOwn(read(),'externalCheckpoint'),false);assert.equal(mode().mode,'frozen');
 assert.equal(transition('legacy','prepared').phase,'prepared');assert.equal(transition('prepared','fenced').phase,'fenced');
 await failStart({overrides:{transportScope:id(9999)}});
 const {policy,scope:scoped,...oldProof}=proof;await failStart({overrides:{cutoverProof:oldProof}});
 await failStart({overrides:{mode:'production'}});
 const prep=f.launch(),[prepared]=await once(prep,'exit');assert.equal(prepared,0,f.logs());await assert.rejects(f.api('read_view'));
 assert.deepEqual(g.post('journal_read',{owner}).confirmed,canonical);assert.equal(mode().mode,'frozen');await failStart({bootstrap:false});
 assert.equal(g.post('write_view',{board:b},{token}).error,'legacy writer fenced');
 assert.equal(transition('fenced','active').phase,'active');assert.deepEqual(mode(),{ok:true,mode:'unified',generation,scope});
 const proc=f.launch({bootstrap:false});await f.ready();assert.deepEqual(await f.http({action:'transport_mode',token}),{ok:true,mode:'unified',generation,scope});
 assert.equal((await f.api('read_view')).id,id(10));assert.equal((await f.http({action:'read_view',token})).ok,false);
 const one=await apply(f,canonical,publish(canonical,11,'normal new figure'));await eventually(()=>f.readDisk().ackedSeq===1,'GAS synced normal figure');
 const dead=once(proc,'exit');proc.kill('SIGKILL');await dead;
 const r=g.post('journal_read',{owner});const op=publish(one,12,'outage figure');assert.equal(g.post('journal_pending_accept',{op,expectedRevision:r.revision},{token}).ok,true);
 f.launch({bootstrap:false});await f.ready();await eventually(()=>f.readDisk().ackedSeq===2&&g.post('journal_read',{owner}).pendingCount===0,'automatic reboot recovery');
 const final=result(model.apply(one,op));assert.deepEqual(g.post('journal_read',{owner}).confirmed,final);assert.deepEqual((await f.api('history_list')).orderedIds,[id(10),id(11),id(12)]);assert.deepEqual(final.state.tombstones,boot.tombstones);
 assert.ok(f.gas.state.requests.every(r=>!r.attestation&&!r.action.includes('witness')&&!r.action.includes('challenge')));
});

test('production-target mode in synthetic VM: exact project/deployment, frozen legacy, two-system recovery',async t=>{
 const f=await fixture(t,{directoryPrefix:'whiteboard-unified-cutover-rehearsal-',envPatch:{WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL:'1'}}),g=f.gas.gas;
 const owner=ownerId,scope=id(8000),scriptId=stage,deploymentId='synthetic-deployment',b=normalize(board('legacy figure preserves ID'));
 const boot={generation,records:[{id:id(10),contentId:hash(b),version:1,order:10,inserted:false,board:b}],tombstones:[{id:id(999),kind:'legacy',marker:'old deletion'}],complete:true};
 const canonical=model.initialize(boot).envelope,legacyCaptureDigest=hash({synthetic:true}),capture={complete:true,legacyDigest:legacyCaptureDigest,canonicalDigest:canonical.digest};
 const checkpoint={generation,owner,seq:0,digest:canonical.digest};
 const p={policy:'two-system-async',scope,scriptId,deploymentId,generation,owner,legacyRevisionBase:1000,stableIdAware:true,writerDirectoryDigest:cutoverDirectoryDigest(generation,owner,f.directory),captures:[capture,structuredClone(capture)],gasCheckpoint:checkpoint,distributorCheckpoint:structuredClone(checkpoint),queues:{inFlight:0,legacyOutbox:0,gasPending:0,deviceDrafts:0,unifiedPending:0},
  ...Object.fromEntries(['privateStorage','separateStorage','separateKey','legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts'].map(k=>[k,true]))};
 const proof={policy:p.policy,scope,scriptId,deploymentId,expectedOwner:owner,proofDigest:hash(p),legacyCaptureDigest,genesisDigest:canonical.digest,legacyRevisionBase:1000,writerDirectoryDigest:p.writerDirectoryDigest};
 g.values.TRANSPORT_SCOPE=scope;delete g.values.UNIFIED_JOURNAL_STAGING_SCRIPT_ID;g.values.UNIFIED_JOURNAL_ENV='production';g.values.UNIFIED_TWO_SYSTEM_PRODUCTION='true';g.values.UNIFIED_TWO_SYSTEM_SCRIPT_ID=scriptId;g.values.UNIFIED_TWO_SYSTEM_DEPLOYMENT_ID=deploymentId;g.values[cutoverProof]=JSON.stringify(p);
 Object.assign(f.config,{mode:'synthetic-production-two-system',cutoverProof:proof,bootstrap:boot,transportScope:scope});
 const read=()=>g.post('journal_cutover_read',{owner});
 const mode=()=>g.post('transport_mode',{}, {token});
 const transition=(expectedPhase,targetPhase)=>g.post('journal_cutover_transition',{owner,expectedPhase,targetPhase,expectedProofDigest:proof.proofDigest});
 const failStart=async options=>{const proc=f.launch(options),[code]=await once(proc,'exit');assert.notEqual(code,0,f.logs());await assert.rejects(f.api('read_view'));};
 // Wrong scope, mixed checkpoint contracts, missing old-deployment fence, or mismatched captures cannot claim.
 for(const broken of [{...p,scriptId:'wrong-script'},{...p,deploymentId:'wrong-deployment'},{...p,scope:id(44)},{...p,gasCheckpoint:{...checkpoint,digest:id(33)}},{...p,externalCheckpoint:checkpoint},{...p,oldDeploymentsFenced:false},{...p,captures:[capture,{...capture,legacyDigest:id(21)}]}]){
  g.values[cutoverProof]=JSON.stringify(broken);assert.equal(g.claim(owner).ok,false);assert.equal(mode().mode,'frozen');
 }
 g.values[cutoverProof]=JSON.stringify(p);
 for(const key of ['UNIFIED_TWO_SYSTEM_PRODUCTION','UNIFIED_TWO_SYSTEM_SCRIPT_ID','UNIFIED_TWO_SYSTEM_DEPLOYMENT_ID']){const val=g.values[key];g.values[key]='wrong';assert.equal(g.claim(owner).ok,false);assert.equal(mode().mode,'frozen');g.values[key]=val;}
 g.fault.deploymentUrl='https://script.google.com/macros/s/other-deployment/exec';assert.equal(g.claim(owner).ok,false);assert.equal(mode().mode,'frozen');delete g.fault.deploymentUrl;
 g.values.UNIFIED_PRODUCTION_GATE='true';assert.equal(g.claim(owner).ok,false);delete g.values.UNIFIED_PRODUCTION_GATE;
 assert.equal(g.claim(owner).ok,true);assert.equal(read().policy,p.policy);assert.equal(Object.hasOwn(read(),'externalCheckpoint'),false);assert.equal(mode().mode,'frozen');
 assert.equal(transition('legacy','prepared').phase,'prepared');assert.equal(transition('prepared','fenced').phase,'fenced');
 await failStart({overrides:{transportScope:id(9999)}});
 const {policy,scope:scoped,scriptId:oldScript,deploymentId:oldDeployment,...oldProof}=proof;await failStart({overrides:{cutoverProof:oldProof}});
 await failStart({overrides:{mode:'production'}});await failStart({overrides:{mode:'production-two-system'}});await failStart({overrides:{mode:'synthetic-cutover-rehearsal'}});await failStart({overrides:{cutoverProof:{...proof,deploymentId:'other-deployment'}}});
 const prep=f.launch(),[prepared]=await once(prep,'exit');assert.equal(prepared,0,f.logs());await assert.rejects(f.api('read_view'));
 assert.deepEqual(g.post('journal_read',{owner}).confirmed,canonical);assert.equal(mode().mode,'frozen');await failStart({bootstrap:false});
 assert.equal(g.post('write_view',{board:b},{token}).error,'legacy writer fenced');
 assert.equal(transition('fenced','active').phase,'active');assert.deepEqual(mode(),{ok:true,mode:'unified',generation,scope});
 const proc=f.launch({bootstrap:false});await f.ready();assert.deepEqual(await f.http({action:'transport_mode',token}),{ok:true,mode:'unified',generation,scope});
 assert.equal((await f.api('read_view')).id,id(10));assert.equal((await f.http({action:'read_view',token})).ok,false);
 const one=await apply(f,canonical,publish(canonical,11,'normal new figure'));await eventually(()=>f.readDisk().ackedSeq===1,'GAS synced normal figure');
 const dead=once(proc,'exit');proc.kill('SIGKILL');await dead;
 const r=g.post('journal_read',{owner});assert.equal(r.mode,'production-two-system');assert.equal(g.post('journal_pending_read',{}, {token}).mode,'unified');const op=publish(one,12,'outage figure');assert.equal(g.post('journal_pending_accept',{op,expectedRevision:r.revision},{token}).ok,true);
 f.launch({bootstrap:false});await f.ready();await eventually(()=>f.readDisk().ackedSeq===2&&g.post('journal_read',{owner}).pendingCount===0,'automatic reboot recovery');
 const final=result(model.apply(one,op));assert.deepEqual(g.post('journal_read',{owner}).confirmed,final);assert.deepEqual((await f.api('history_list')).orderedIds,[id(10),id(11),id(12)]);assert.deepEqual(final.state.tombstones,boot.tombstones);
 assert.ok(f.gas.state.requests.every(r=>!r.attestation&&!r.action.includes('witness')&&!r.action.includes('challenge')));
});
