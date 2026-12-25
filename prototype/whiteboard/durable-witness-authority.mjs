// Independent SYNTHETIC LOOPBACK signature authority. No production key,
// endpoint, configuration, daemon activation or external deployment.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash,createPublicKey,randomUUID,sign,verify,timingSafeEqual} from 'node:crypto';
import {witnessKeyId,validExpected} from './production-witness.mjs';
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const checkpoint=x=>exact(x,['seq','digest'])&&integer(x.seq)&&hex(x.digest);
const identityFields=['scope','generation','owner','hostDigest','writerDirectoryDigest','proofDigest'];
const rowFields=['previous','checkpoint','opId'];
const MAX_BYTES=8*1024*1024,MAX_ROWS=10000;
const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const tail=d=>d.rows.at(-1)?.checkpoint??d.genesis;
const syncDir=dir=>{const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
const denied=()=>({ok:false,error:'witness refused'});
function canonicalRow(row){return {previous:{seq:row.previous.seq,digest:row.previous.digest},checkpoint:{seq:row.checkpoint.seq,digest:row.checkpoint.digest},opId:row.opId};}
function validateData(d,identity,genesis,anchor,keyId){
 if(!exact(d,['identity','genesis','keyId','rows'])||d.keyId!==keyId||!same(d.identity,identity)||!same(d.genesis,genesis)||!Array.isArray(d.rows)||d.rows.length>MAX_ROWS)return false;
 let previous=genesis;const ids=new Set();
 for(const row of d.rows){
  if(!exact(row,rowFields)||!validExpected('commit',{...identity,...row})||!same(row,canonicalRow(row))||!same(row.previous,previous)||ids.has(row.opId))return false;
  ids.add(row.opId);previous=row.checkpoint;
 }
 return anchor.seq<=d.rows.length&&same(anchor,anchor.seq===0?genesis:d.rows[anchor.seq-1].checkpoint);
}
function privateFile(file){
 const s=fs.lstatSync(file);
 return s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.size<=MAX_BYTES;
}
function authorized(actual,expected){
 if(typeof actual!=='string')return false;
 const a=Buffer.from(actual),e=Buffer.from('Bearer '+expected);
 return a.length===e.length&&timingSafeEqual(a,e);
}
export async function openSyntheticWitnessAuthority({mode,directory,identity,genesis,anchor,initialize=false,privateKey,keyId,clientToken,now=Date.now,fault=()=>{}}){
 if(mode!=='synthetic-witness-authority'||!exact(identity,identityFields)||!checkpoint(genesis)||genesis.seq!==0||
    !validExpected('checkpoint-read',{...identity,checkpoint:genesis})||!checkpoint(anchor)||
    privateKey?.type!=='private'||typeof clientToken!=='string'||clientToken.length<32)throw Error('synthetic authority configuration refused');
 const real=fs.realpathSync(directory),s=fs.statSync(real);
 if(real!==directory||path.dirname(real)!==fs.realpathSync(os.tmpdir())||!path.basename(real).startsWith('whiteboard-witness-authority-')||
    !s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0)throw Error('private independent synthetic authority directory required');
 const publicKey=createPublicKey(privateKey),jwk=publicKey.export({format:'jwk'});
 if(witnessKeyId(jwk)!==keyId)throw Error('witness key pin mismatch');
 const fixed=structuredClone(identity),seed={seq:0,digest:genesis.digest},minimum={seq:anchor.seq,digest:anchor.digest};
 const file=path.join(real,'authority.json'),lock=path.join(real,'authority.lock');
 const lockFd=fs.openSync(lock,'wx',0o600);let data,stopped=false,closed=false,server;
 const unlock=()=>{fs.closeSync(lockFd);fs.unlinkSync(lock);syncDir(real);};
 const manifestMessage=digest=>Buffer.from('whiteboard-synthetic-authority-manifest-v1\n'+digest);
 function persist(next){
  const digest=hash(next),signature=sign('sha256',manifestMessage(digest),privateKey).toString('base64url');
  const raw=JSON.stringify({data:next,digest,signature});
  if(Buffer.byteLength(raw)>MAX_BYTES)throw Error('authority capacity');
  const temp=path.join(real,'authority-'+randomUUID()+'.tmp'),fd=fs.openSync(temp,'wx',0o600);
  try{fs.writeFileSync(fd,raw);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fault('beforeRename');fs.renameSync(temp,file);fault('afterRename');syncDir(real);fault('afterSync');
  data=next;
 }
 try{
  let existing;try{fs.lstatSync(file);existing=true;}catch(e){if(e.code!=='ENOENT')throw e;existing=false;}
  if(existing){
   if(initialize||!privateFile(file))throw Error('authority already initialized or invalid file');
   const p=JSON.parse(fs.readFileSync(file,'utf8'));
   if(!exact(p,['data','digest','signature'])||hash(p.data)!==p.digest||typeof p.signature!=='string'||
      !/^[A-Za-z0-9_-]+$/.test(p.signature)||Buffer.from(p.signature,'base64url').toString('base64url')!==p.signature||
      !verify('sha256',manifestMessage(p.digest),publicKey,Buffer.from(p.signature,'base64url'))||!validateData(p.data,fixed,seed,minimum,keyId))throw Error('authority rollback or invalid chain');
   const fd=fs.openSync(file,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
   syncDir(real);data=p.data;
  }else{
   if(!initialize||!same(minimum,seed))throw Error('explicit authority bootstrap required');
   persist({identity:fixed,genesis:seed,keyId,rows:[]});
  }
 }catch(e){unlock();throw e;}
 const header=encode({alg:'RS256',typ:'whiteboard-witness+jws',kid:keyId});
 function handle(body){
  if(stopped||closed||!body||typeof body!=='object'||Array.isArray(body))return denied();
  const {action,nonce,issuedAt,...expected}=body;
  const purpose=action==='attest_checkpoint'?'checkpoint-read':action==='attest_commit'?'commit':action==='attest_projection'?'projection':null;
  const current=now();
  if(!purpose||!hex(nonce)||!integer(issuedAt)||!integer(current)||issuedAt>current||current-issuedAt>=60000||
     !validExpected(purpose,expected)||!identityFields.every(k=>fixed[k]===expected[k]))return denied();
  const head=tail(data);
  if(purpose==='checkpoint-read'){
   if(!same({seq:expected.checkpoint.seq,digest:expected.checkpoint.digest},head))return denied();
  }else{
   const row=canonicalRow(expected),existing=data.rows.find(r=>r.opId===row.opId);
   if(purpose==='projection'){
    // Historical exact membership, not current-head assertion and no writes.
    if(!existing||!same(row,existing))return denied();
   }else if(existing){
    // Commit retries assert CURRENT highwater, not stale historical receipt.
    if(!same(row,existing)||!same(head,row.checkpoint))return denied();
   }else{
    if(!same(row.previous,head)||data.rows.length>=MAX_ROWS)return denied();
    try{persist({...data,rows:[...data.rows,row]});}catch{stopped=true;return denied();}
   }
  }
  const payload={version:1,purpose,audience:'whiteboard-production',nonce,iat:current,exp:current+30000,...expected};
  const message=header+'.'+encode(payload);
  return {ok:true,attestation:message+'.'+sign('sha256',Buffer.from(message),privateKey).toString('base64url')};
 }
 server=http.createServer(async(req,res)=>{
  const reply=(status,b)=>res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(b));
  if(req.method!=='POST'||req.url!=='/attest'||!authorized(req.headers.authorization,clientToken))return reply(403,denied());
  let raw='',size=0;
  try{
   for await(const part of req){size+=part.length;if(size>35000)return reply(413,denied());raw+=part;}
   const body=JSON.parse(raw);
   if(JSON.stringify(body)!==raw)return reply(400,denied());
   const result=handle(body);reply(result.ok?200:409,result);
  }catch{if(!res.headersSent)reply(400,denied());}
 });
 try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});}
 catch(e){unlock();throw e;}
 return {
  endpoint:'http://127.0.0.1:'+server.address().port+'/attest',
  // Synthetic operator inspection only, never exposed via HTTP.
  status:()=>({checkpoint:structuredClone(tail(data)),rows:data.rows.length,stopped:stopped||closed}),
  async close(){if(closed)return;closed=true;server.closeAllConnections();await new Promise(r=>server.close(r));unlock();}
 };
}
