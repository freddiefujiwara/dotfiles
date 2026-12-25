import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {normalizeCutoverBoard as normalize,previewCutover,verifyCutover} from '../prototype/whiteboard/production-cutover-dry-run.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex'),gen='a'.repeat(64),owner='00000000-0000-4000-8000-000000000001';
const board=text=>normalize({schema:1,demo:true,objects:[{id:'text',type:'text',x:0,y:0,w:100,h:20,text}]});
const row=(text,rev)=>({id:hash(board(text)),rev:String(rev),board:board(text)});
const snapshot=(extra={})=>({generation:gen,raw:null,history:[],tombstones:{},pending:[],complete:true,confirmTail:null,...extra});
const mode='synthetic-dry-run',scriptId='synthetic-script',deploymentId='synthetic-deployment';
function input(s=snapshot()){
 const p=previewCutover({mode,snapshot:s}),target={generation:gen,owner,scriptId,deploymentId,legacyDirectory:'/synthetic/legacy',directory:'/synthetic/whiteboard-unified-new',
  legacyStorageIds:['synthetic-old-folder','synthetic-old-board'],folderId:'synthetic-new-folder',legacyKeyFingerprints:['b'.repeat(64)],journalKeyFingerprint:'c'.repeat(64),configMode:'0600',directoryMode:'0700'};
 const fence={phase:'fenced',generation:gen,owner,scriptId,deploymentId,claimedOwner:owner,legacyIngressClosed:true,legacyWriterStopped:true,mutationFenceInstalled:true,legacyInFlight:0,legacyHistoryOutbox:0,legacyFallbackPending:0,legacyClientDrafts:0,unifiedPending:0};
 const anchor={generation:gen,owner,scriptId,deploymentId,captureDigest:p.captureDigest,seq:0,digest:p.genesisDigest};
 const externalCheckpoint={generation:gen,owner,seq:0,digest:p.genesisDigest};
 return {mode,snapshot:s,repeatedSnapshot:structuredClone(s),target,fence,anchor,externalCheckpoint,distributorCheckpoint:structuredClone(externalCheckpoint)};
}

test('preview and fenced proof preserve exact edited stable IDs, order, tombstones; never activate',()=>{
 const old=row('older',10),original=row('original',20),newest=row('newest',30),edited=board('edited');
 const s=snapshot({raw:{rev:'25',board:original.board},history:[{...newest,inserted:true},{...original,board:edited,contentId:hash(edited)},old],confirmTail:newest.id,tombstones:{['d'.repeat(64)]:'deleted-marker'}});
 const f=input(s),before=structuredClone(f),p=previewCutover({mode,snapshot:s}),verified=verifyCutover(f);
 assert.equal(verified.activationAllowed,false);assert.equal(verified.syntheticProofConsistent,true);assert.equal(verified.latestId,newest.id);
 assert.deepEqual(p.records.map(r=>r.id),[old.id,original.id,newest.id]);assert.equal(p.records[1].contentId,hash(edited));assert.equal(p.tombstoneCount,1);
 assert.equal(p.legacyRevisionBase,30);assert.equal(verified.checkpoint.digest,p.genesisDigest);assert.equal(verified.proposedPhase,'active');assert.equal(p.size.bootstrapRoute,'direct-request-size-estimate');assert.equal(p.size.storageFits,true);assert.deepEqual(f,before);
 assert.ok(!JSON.stringify(verified).includes('deleted-marker'));assert.ok(!Object.hasOwn(verified.records[0],'board'));
});
test('preview refuses production modes, incomplete capture, wrong tail, tombstone overlap and undrained history',()=>{
 const a=row('a',1);
 assert.throws(()=>previewCutover(),/synthetic rehearsal/);
 assert.throws(()=>verifyCutover(),/synthetic rehearsal/);
 assert.throws(()=>previewCutover({mode,snapshot:snapshot(),extra:true}),/invalid preview input/);
 assert.throws(()=>verifyCutover({...input(),extra:true}),/invalid proof input/);
 assert.throws(()=>previewCutover({mode:'production',snapshot:snapshot()}),/synthetic rehearsal/);
 for(const s of [snapshot({complete:false}),snapshot({history:[a]}),snapshot({raw:{rev:'1',board:a.board},tombstones:{[a.id]:'deleted'}}),snapshot({pending:[{}]})])
  assert.throws(()=>previewCutover({mode,snapshot:s}));
 const valid=snapshot({raw:{rev:'1',board:a.board},admitRaw:true,confirmTail:a.id});assert.equal(previewCutover({mode,snapshot:valid}).latestId,a.id);
});
test('separate independent capture and exact fenced proof is required',()=>{
 const f=input();
 assert.throws(()=>verifyCutover({...f,mode:'production'}),/synthetic rehearsal/);
 assert.throws(()=>verifyCutover({...f,repeatedSnapshot:snapshot({tombstones:{['d'.repeat(64)]:'new'}})}),/captures differ/);
 for(const [k,v] of Object.entries({phase:'prepared',generation:'e'.repeat(64),owner:'wrong',scriptId:'other-script',deploymentId:'other-deployment',claimedOwner:'wrong',legacyIngressClosed:false,legacyWriterStopped:false,mutationFenceInstalled:false,
  legacyInFlight:1,legacyHistoryOutbox:1,legacyFallbackPending:1,legacyClientDrafts:1,unifiedPending:1}))assert.throws(()=>verifyCutover({...f,fence:{...f.fence,[k]:v}}),/not fenced/);
 assert.throws(()=>verifyCutover({...f,fence:{...f.fence,extra:true}}),/not fenced/);
 for(const [k,v] of Object.entries({generation:'e'.repeat(64),owner:'wrong',scriptId:'other-script',deploymentId:'other-deployment',captureDigest:'e'.repeat(64),seq:1,digest:'e'.repeat(64)}))
  assert.throws(()=>verifyCutover({...f,anchor:{...f.anchor,[k]:v}}),/checkpoint mismatch/);
 assert.throws(()=>verifyCutover({...f,anchor:null}),/checkpoint mismatch/);
 for(const field of ['externalCheckpoint','distributorCheckpoint'])for(const [k,v] of Object.entries({generation:'e'.repeat(64),owner:'wrong',seq:1,digest:'e'.repeat(64),extra:true}))assert.throws(()=>verifyCutover({...f,[field]:{...f[field],[k]:v}}),/independent checkpoint mismatch/);
 const huge=row('rev',9999999999999);assert.throws(()=>verifyCutover(input(snapshot({history:[huge],confirmTail:huge.id}))),/no compatibility revision available/);
});
test('target refuses overlap, wrong identities, secret substitution and nonprivate declarations',()=>{
 const f=input();
 const patches=[null,{generation:'b'.repeat(64)},{owner:'wrong'},{scriptId:''},{deploymentId:''},{legacyDirectory:'relative'},{legacyDirectory:'/'},{legacyDirectory:'/synthetic/legacy/'},{directory:'/synthetic/legacy'},{directory:'/synthetic/legacy/whiteboard-unified-new'},{legacyDirectory:'/synthetic/whiteboard-unified-new/inside'},
  {directory:'/synthetic/other'},{configMode:'0644'},{directoryMode:'0755'},{legacyStorageIds:[]},{legacyStorageIds:['synthetic-old-folder','synthetic-old-folder']},{folderId:'synthetic-old-folder'},{folderId:''},{legacyKeyFingerprints:[]},{journalKeyFingerprint:'b'.repeat(64)},{journalKeyFingerprint:'wrong'},{extra:true}];
 for(const p of patches)assert.throws(()=>verifyCutover({...f,target:p===null?null:{...f.target,...p}}),/invalid or overlapping synthetic target/);
});
test('image-rich history flags private-file or chunk-sealed bootstrap and rejects oversized genesis without eviction',()=>{
 const imageBoard=(tag,count)=>normalize({schema:1,demo:true,objects:Array.from({length:count},(_,i)=>({id:'img'+i,type:'image',x:0,y:0,w:100,h:20,src:'data:image/png;base64,'+'A'.repeat(119000),text:tag}))});
 const mk=(tag,order,count)=>{const b=imageBoard(tag,count);return {id:hash(b),rev:String(order),board:b};};
 const a=mk('a',1,1),b=mk('b',2,1),small=snapshot({history:[b,a],confirmTail:b.id});
 const s=previewCutover({mode,snapshot:small});assert.equal(s.size.bootstrapRoute,'private-file-or-chunk-seal-required');assert.equal(s.records.length,2);assert.equal(s.size.storageFits,true);
 const bigA=mk('a',1,40),bigB=mk('b',2,40),big=snapshot({history:[bigB,bigA],confirmTail:bigB.id});
 const p=previewCutover({mode,snapshot:big});assert.equal(p.size.storageFits,false);assert.equal(p.records.length,2);assert.throws(()=>verifyCutover(input(big)),/manifest capacity/);
});
test('canonical board validator matches legacy and daemon exact normalized shape',()=>{
 const root=new URL('../.bin/',import.meta.url);
 const legacy=fs.readFileSync(new URL('whiteboard-server.mjs',root),'utf8'),unified=fs.readFileSync(new URL('whiteboard-unified-server.mjs',root),'utf8');
 const a=legacy.slice(legacy.indexOf('function validate(s)'),legacy.indexOf('\nconst clients',legacy.indexOf('function validate(s)')));
 const b=unified.slice(unified.indexOf('function normalize(s)'),unified.indexOf('\nconst model=createJournalModel(normalize);'));
 const v=vm.runInNewContext(a+'\nvalidate'),n=vm.runInNewContext(b+'\nnormalize');
 const fixture={schema:1,demo:true,orientation:'portrait',objects:[{id:'a',type:'text',x:1,y:2,w:3,h:4,text:'hello'},{id:'b',type:'image',x:1,y:2,w:3,h:4,src:'data:image/png;base64,AA=='},{id:'c',type:'line',x:1,y:2,w:3,h:4}]};
 for(const x of [fixture,{...fixture,orientation:'landscape'}, {...fixture,orientation:undefined}])assert.equal(JSON.stringify(normalize(x)),JSON.stringify(v(x))),assert.equal(JSON.stringify(normalize(x)),JSON.stringify(n(x)));
 for(const x of [null,{...fixture,demo:false},{...fixture,orientation:'invalid'},{...fixture,objects:[fixture.objects[0],fixture.objects[0]]},{...fixture,objects:[{...fixture.objects[0],w:0}]},{...fixture,objects:[{...fixture.objects[1],src:'invalid'}]}])
   for(const validate of [normalize,v,n])assert.throws(()=>validate(x));
});
test('CLI requires explicit private synthetic file and never changes it',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whiteboard-cutover-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'fixture.json'),data=JSON.stringify(input()),cli=new URL('../.bin/whiteboard-cutover-dry-run.mjs',import.meta.url);
 const run=(...args)=>spawnSync(process.execPath,[cli.pathname,...args],{encoding:'utf8'});
 fs.writeFileSync(file,data,{mode:0o600});
 const verified=run('--verify',file);assert.equal(verified.status,0,verified.stderr);assert.equal(JSON.parse(verified.stdout).activationAllowed,false);
 const previewFile=path.join(dir,'preview.json');fs.writeFileSync(previewFile,JSON.stringify({mode,snapshot:snapshot()}),{mode:0o600});const preview=run('--preview',previewFile);assert.equal(preview.status,0,preview.stderr);assert.equal(JSON.parse(preview.stdout).activationAllowed,false);
 assert.equal(fs.readFileSync(file,'utf8'),data);assert.deepEqual(fs.readdirSync(dir).sort(),['fixture.json','preview.json']);
 for(const args of [[],['--activate',file],['--preview','relative'],['--verify',file,'extra']])assert.equal(run(...args).status,1);
 fs.chmodSync(file,0o644);assert.equal(run('--preview',file).status,1);
 fs.chmodSync(file,0o600);fs.writeFileSync(file,JSON.stringify({mode,snapshot:snapshot({complete:false})}));const badCapture=run('--preview',file);assert.equal(badCapture.status,1);assert.equal(badCapture.stderr,'synthetic cutover dry-run refused: invalid_migration_snapshot\n');
 fs.writeFileSync(file,JSON.stringify({...input(),mode:'production'}));const rejected=run('--verify',file);assert.equal(rejected.status,1);assert.equal(rejected.stdout,'');assert.equal(rejected.stderr,'synthetic cutover dry-run refused: synthetic rehearsal required\n');
});

test('explicit two-system proof compares GAS and distributor; no fabricated third checkpoint',()=>{
 const {externalCheckpoint,...f}=input(),two={...f,policy:'two-system-async',gasCheckpoint:externalCheckpoint};
 const ready=verifyCutover(two);assert.equal(ready.policy,two.policy);assert.equal(ready.activationAllowed,false);assert.equal(ready.syntheticProofConsistent,true);
 assert.notEqual(ready.proofDigest,verifyCutover(input()).proofDigest);
 assert.ok(ready.productionPrerequisites.some(x=>x.includes('unreplicated disk loss risk')));
 assert.throws(()=>verifyCutover({...two,externalCheckpoint}),/invalid proof input/);
 assert.throws(()=>verifyCutover({...two,policy:'wrong'}),/invalid proof input/);
 assert.throws(()=>verifyCutover({...two,gasCheckpoint:{...externalCheckpoint,seq:1}}),/two-system checkpoint mismatch/);
 assert.throws(()=>verifyCutover({...two,distributorCheckpoint:null}),/two-system checkpoint mismatch/);
 assert.throws(()=>verifyCutover({...two,mode:'production'}),/synthetic rehearsal/);
});
