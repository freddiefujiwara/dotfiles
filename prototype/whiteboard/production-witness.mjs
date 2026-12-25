// Executable verification and challenge transport for a future independent
// production witness. No production startup or write authorization is wired
// to this module. A successful proof alone is never an activation decision.
import {createHash,createPublicKey,randomBytes,verify} from 'node:crypto';
const ID=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const OWNER=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const same=(a,b)=>a===b;
const hash=x=>createHash('sha256').update(x).digest('hex');
const type='whiteboard-witness+jws',audience='whiteboard-production',maxAge=60000,skew=5000;
const flags=['legacyIngressClosed','legacyWriterStopped','mutationFenceInstalled','oldDeploymentsFenced','completeTombstones','completeQueues','completeDeviceDrafts','exclusiveOwner','independentHighWater'];
const queueFields=['inFlight','legacyOutbox','gasPending','deviceDrafts','unifiedPending'];
const identityFields=['scope','generation','owner','hostDigest','writerDirectoryDigest','proofDigest'];
const admissionFields=[...identityFields,'phase','legacyCaptureDigest','genesisDigest','legacyRevisionBase','checkpoint'];
const commitFields=[...identityFields,'previous','checkpoint','opId'];
const readFields=[...identityFields,'checkpoint'];
const fieldsFor=purpose=>purpose==='cutover-admission'?admissionFields:purpose==='checkpoint-read'?readFields:commitFields;
const envelopeFields=['version','purpose','audience','nonce','iat','exp'];

function bytes(encoded){
 if(typeof encoded!=='string'||!encoded.length||!/^[A-Za-z0-9_-]+$/.test(encoded))throw Error('invalid witness encoding');
 const value=Buffer.from(encoded,'base64url');
 if(value.toString('base64url')!==encoded)throw Error('invalid witness encoding');
 return value;
}
function jsonPart(encoded){
 const raw=bytes(encoded).toString('utf8'),value=JSON.parse(raw);
 if(JSON.stringify(value)!==raw)throw Error('noncanonical witness JSON');
 return value;
}
export function witnessKeyId(jwk){
 if(!exact(jwk,['kty','n','e'])||jwk.kty!=='RSA'||jwk.e!=='AQAB'||typeof jwk.n!=='string'||jwk.n.length>700)throw Error('invalid witness public key');
 const modulus=bytes(jwk.n);
 if(modulus.length<256||modulus.length>512||modulus[0]<128||!(modulus.at(-1)&1))throw Error('invalid witness public key');
 const key=createPublicKey({key:jwk,format:'jwk'}),bits=key.asymmetricKeyDetails?.modulusLength;
 if(key.asymmetricKeyType!=='rsa'||!integer(bits)||bits<2048||bits>4096)throw Error('invalid witness public key');
 return hash(JSON.stringify({e:jwk.e,kty:'RSA',n:jwk.n}));
}
const checkpoint=x=>exact(x,['seq','digest'])&&integer(x.seq)&&ID(x.digest);
function validIdentity(x){return identityFields.every(k=>k==='owner'?OWNER(x[k]):ID(x[k]));}
export function validExpected(purpose,x){
 if(purpose==='cutover-admission')return exact(x,admissionFields)&&validIdentity(x)&&['fenced','active'].includes(x.phase)&&ID(x.legacyCaptureDigest)&&ID(x.genesisDigest)&&
  integer(x.legacyRevisionBase)&&x.legacyRevisionBase>0&&x.legacyRevisionBase<9999999999999&&checkpoint(x.checkpoint)&&
  (x.phase==='active'||x.checkpoint.seq===0&&x.checkpoint.digest===x.genesisDigest)&&(x.checkpoint.seq!==0||x.checkpoint.digest===x.genesisDigest);
 if(purpose==='checkpoint-read')return exact(x,readFields)&&validIdentity(x)&&checkpoint(x.checkpoint);
 return ['commit','projection'].includes(purpose)&&exact(x,commitFields)&&validIdentity(x)&&checkpoint(x.previous)&&checkpoint(x.checkpoint)&&OWNER(x.opId)&&
  x.checkpoint.seq===x.previous.seq+1&&x.checkpoint.digest!==x.previous.digest;
}
function validateTime(challenge,now,payload){
 return exact(challenge,['nonce','issuedAt'])&&ID(challenge.nonce)&&integer(challenge.issuedAt)&&integer(now)&&challenge.issuedAt<=now&&now-challenge.issuedAt<maxAge&&
  payload.nonce===challenge.nonce&&integer(payload.iat)&&integer(payload.exp)&&payload.iat>=challenge.issuedAt-skew&&payload.iat<=now+skew&&
  payload.exp>now&&payload.exp>payload.iat&&payload.exp-payload.iat<=maxAge;
}
// Return only a verified signed assertion, not activation permission.
// A pin is supplied out of band by the operator; never load a key from JWS.
export function verifyWitness({attestation,jwk,keyId,purpose,expected,challenge,now}){
 if(!validExpected(purpose,expected)||!ID(keyId)||witnessKeyId(jwk)!==keyId||typeof attestation!=='string'||attestation.length>12000)throw Error('witness contract refused');
 const parts=attestation.split('.');
 if(parts.length!==3)throw Error('invalid witness envelope');
 const [encodedHeader,encodedPayload,encodedSignature]=parts,header=jsonPart(encodedHeader);
 if(!exact(header,['alg','typ','kid'])||header.alg!=='RS256'||header.typ!==type||header.kid!==keyId)throw Error('witness header refused');
 const key=createPublicKey({key:jwk,format:'jwk'}),signature=bytes(encodedSignature);
 if(signature.length!==Math.ceil(key.asymmetricKeyDetails.modulusLength/8)||!verify('RSA-SHA256',Buffer.from(encodedHeader+'.'+encodedPayload),key,signature))throw Error('witness signature refused');
 const p=jsonPart(encodedPayload),fields=fieldsFor(purpose);
 const admission=purpose==='cutover-admission';
 if(!exact(p,[...envelopeFields,...fields,...(admission?[...flags,'queues']:[])])||p.version!==1||p.purpose!==purpose||p.audience!==audience||
  !validateTime(challenge,now,p)||!fields.every(k=>['checkpoint','previous'].includes(k)?checkpoint(p[k])&&p[k].seq===expected[k].seq&&p[k].digest===expected[k].digest:same(p[k],expected[k]))||
  (admission&&(!flags.every(k=>p[k]===true)||!exact(p.queues,queueFields)||!queueFields.every(k=>p.queues[k]===0))))throw Error('witness assertion refused');
 return {verified:true,activationAllowed:false,purpose,checkpoint:structuredClone(p.checkpoint)};
}

// Real request contract, deliberately not called by a production daemon.
// A future independently administered witness MUST authenticate the writer,
// attest its own stop/ownership evidence and atomically persist compare-and-
// swap high-water before signing. It must not echo the submitted expected
// checkpoint as proof. A timeout leaves an ambiguous intent, not success.
async function boundedText(r){
 const reader=r.body?.getReader();
 if(!reader)throw Error('witness response missing');
 const chunks=[];let total=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;
   total+=value.length;if(total>35000)throw Error('witness response too large');chunks.push(Buffer.from(value));}
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
 }catch(e){await reader.cancel().catch(()=>{});throw e;}
 finally{reader.releaseLock();}
}
export function createWitnessClient({endpoint,jwk,keyId,clientToken,mode,fetch=globalThis.fetch,now=Date.now}){
 const url=new URL(endpoint),loopback=mode==='synthetic-witness'&&url.protocol==='http:'&&url.hostname==='127.0.0.1';
 const host=url.hostname.toLowerCase();
 const obviousLocal=host==='localhost'||host.endsWith('.localhost')||host.startsWith('127.')||['0.0.0.0','[::]','[::1]'].includes(host)||host.startsWith('[::ffff:7f');
 const production=mode==='production-witness'&&url.protocol==='https:'&&!obviousLocal;
 if((!loopback&&!production)||url.username||url.password||url.search||url.hash||typeof clientToken!=='string'||clientToken.length<32||
  !ID(keyId)||witnessKeyId(jwk)!==keyId)throw Error('witness client configuration refused');
 return async (purpose,expected,issuedChallenge)=>{
  if(!validExpected(purpose,expected))throw Error('witness expected state refused');
  const challenge=issuedChallenge??{nonce:randomBytes(32).toString('hex'),issuedAt:now()};
  const current=now();if(!exact(challenge,['nonce','issuedAt'])||!ID(challenge.nonce)||!integer(challenge.issuedAt)||!integer(current)||challenge.issuedAt>current||current-challenge.issuedAt>=maxAge)throw Error('witness challenge refused');
  const action=purpose==='cutover-admission'?'attest_cutover':purpose==='checkpoint-read'?'attest_checkpoint':purpose==='projection'?'attest_projection':'attest_commit';
  const r=await fetch(url.href,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+clientToken},credentials:'omit',cache:'no-store',
   redirect:'error',signal:AbortSignal.timeout(5000),body:JSON.stringify({action,...challenge,...expected})});
  if(!r.ok)throw Error('witness transport unavailable');
  const raw=await boundedText(r);
  const body=JSON.parse(raw);
  if(!exact(body,['ok','attestation'])||body.ok!==true)throw Error('witness response refused');
  const verified=verifyWitness({attestation:body.attestation,jwk,keyId,purpose,expected,challenge,now:now()});
  // Internal relay only: the exact GAS-issued challenge may require this JWS
  // once at the separate management endpoint. Never expose it in logs/UI.
  return {...verified,attestation:body.attestation};
 };
}
