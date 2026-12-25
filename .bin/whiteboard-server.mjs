#!/usr/bin/env node
// whiteboard realtime server: key-authenticated POST and viewer-authenticated history selection, GET latest, SSE push.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createHistoryQueue} from './whiteboard-history-queue.mjs';
import {transportMode,createLegacyWriteFence} from './whiteboard-transport-contract.mjs';

const PORT = 8911;
const DIR = path.join(os.homedir(), '.local/share/whiteboard');
const BOARD_FILE = path.join(DIR, 'board.json');
const POST_META = path.join(DIR, 'post-meta.json');
const legacyFrozen=createLegacyWriteFence({configured:process.env.WHITEBOARD_LEGACY_WRITE_FROZEN,marker:path.join(DIR,'legacy-write-fence'),lstat:fs.lstatSync});
const transportScope=process.env.WHITEBOARD_TRANSPORT_SCOPE;
const KEY_FILE = path.join(os.homedir(), '.config/whiteboard/write-key');
const VIEW_FILE = path.join(os.homedir(), '.config/whiteboard/view-token');
// Trusted history deployment configuration only;
// callers cannot supply an endpoint or cause credentials to go elsewhere.
const HISTORY_ENDPOINT = process.env.WHITEBOARD_HISTORY_ENDPOINT ||
  'https://script.google.com/macros/s/AKfycbwCfHakfs0G9-pJYF3VgmSp_TQji7XrNGiodsup08bmBDPr9fdKA39X5M4MAI3BHR1t/exec';
fs.mkdirSync(DIR, { recursive: true });
let key = '';
try { key = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch {}
if (!key || key.length < 32) { console.error('write key missing/short'); process.exit(1); }
let viewToken=''; try { viewToken = fs.readFileSync(VIEW_FILE,'utf8').trim(); } catch {}
if (!viewToken || viewToken.length < 32) { console.error('view token missing/short'); process.exit(1); }

let board = null, rev = '0', lastPost = null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
try {
  const raw = fs.readFileSync(BOARD_FILE, 'utf8');
  board = validate(JSON.parse(raw));
  rev = String(Math.floor(fs.statSync(BOARD_FILE).mtimeMs));
  try { const meta = JSON.parse(fs.readFileSync(POST_META,'utf8')); if (meta.hash === hash(board)) { lastPost = meta; rev = String(Math.max(Number(rev),Number(meta.rev))); } } catch {}
} catch {}

function validate(s) {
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

const clients = new Set();
// In-memory cursor only: new viewers do not replay older display commands.
let displayCursor=Date.now(), displayCommand=null;
let historyCursor=Date.now(), historyCommand=null;
// Inserted figures wait on the newer side of the live board. They never
// replace board.json/rev; viewers archive them and walk with ▶ in order.
let inserts=[];
function displayState(after){
  return {displayCursor,...(displayCommand&&Number.isSafeInteger(after)&&after<displayCursor?{display:displayCommand}:{})};
}
function broadcastDisplay(id){
  displayCursor=Math.max(Date.now(),displayCursor+1);
  displayCommand={action:'show_history',id,cursor:displayCursor};
  const msg=`data: ${JSON.stringify(displayCommand)}\n\n`;
  for(const res of clients){try{res.write(msg);}catch{}}
}
// Archive notifications are invalidations, not display commands or live revisions.
function historyState(after){
  return {historyCursor,...(historyCommand&&Number.isSafeInteger(after)&&after<historyCursor?{historyChanged:historyCommand}:{})};
}
function broadcastHistory(id,entry=null,pending=false,error){
  historyCursor=Math.max(Date.now(),historyCursor+1);
  historyCommand={action:'history_updated',id,cursor:historyCursor,...(entry?{entry,pending}:{}),...(error?{error}:{})};
  const msg=`data: ${JSON.stringify(historyCommand)}\n\n`;
  for(const res of clients){try{res.write(msg);}catch{}}
}
function payload() { return JSON.stringify({ ok: true, rev, board, serverTime: Date.now() }); }
function broadcast() {
  const msg = `data: ${payload()}\n\n`;
  for (const res of clients) { try { res.write(msg); } catch {} }
}
let deletingHistory=false,restoringHistory=false,historyEditsInFlight=0;
const validHistoryId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);

function saveCurrent(next,postId=null,submittedAt=Date.now()){
  if(legacyFrozen())throw Error('legacy writer fenced');
  const nextRev=String(Math.max(Date.now(),Number(rev)+1));
  const meta={postId,submittedAt,rev:nextRev,hash:hash(next)};
  fs.writeFileSync(BOARD_FILE+'.tmp',JSON.stringify(next));
  fs.renameSync(BOARD_FILE+'.tmp',BOARD_FILE);
  board=next;rev=nextRev;lastPost=meta;
  try{fs.writeFileSync(POST_META+'.tmp',JSON.stringify(meta));fs.renameSync(POST_META+'.tmp',POST_META);}catch{}
  broadcast();
  const syncFile=process.env.WHITEBOARD_SYNC_FILE;
  if(syncFile)fs.writeFile(syncFile,JSON.stringify(board),()=>{});
}

async function gasRequest(action,params={}){
  // Central backstop for in-flight requests and the durable edit queue.
  // Throw (retryable), never return forbidden and discard an accepted job.
  if(!['history_list','history_get','history_restore_info'].includes(action)&&legacyFrozen())throw Error('legacy writer fenced');
  const resp=await fetch(HISTORY_ENDPOINT,{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},
    body:JSON.stringify({action,token:viewToken,...params}),signal:AbortSignal.timeout(['history_update','history_restore_live'].includes(action)?15000:6000)});
  if(!resp.ok)throw Error('history unavailable');
  return resp.json();
}
async function gasHistory(action,params={}){
  const result=await gasRequest(action,params);
  if(!result.ok)throw Error('history unavailable');
  return result;
}

async function lookupHistory(id){
  const list=await gasHistory('history_list',{knownIds:[id]});
  if(!Array.isArray(list.entries)||!Array.isArray(list.deletedIds)||
     !list.entries.every(e=>validHistoryId(e.id)&&typeof e.rev==='string'&&/^\d{1,13}$/.test(e.rev)&&
       (e.contentId===undefined||validHistoryId(e.contentId))))throw Error('invalid history');
  return list;
}

// The queue is persisted before acknowledging or notifying. GAS is a
// background destination, not on the notification's critical path.
const QUEUE_FILE=path.join(DIR,'history-outbox.json');
const queue=createHistoryQueue({
 load:()=>{try{return JSON.parse(fs.readFileSync(QUEUE_FILE,'utf8'));}catch(e){if(e.code==='ENOENT')return [];throw e;}},
 save:jobs=>{fs.writeFileSync(QUEUE_FILE+'.tmp',JSON.stringify(jobs),{mode:0o600});fs.renameSync(QUEUE_FILE+'.tmp',QUEUE_FILE);},
 write:job=>gasRequest('history_update',{id:job.entry.id,expectedContentId:job.expected,board:job.entry.board}),
 notify:broadcastHistory,hash
});
const editCache=new Map();
function cacheEditableHistory(id,entry){
 if(entry?.id!==id||!validHistoryId(entry.contentId??id)||hash(validate(entry.board))!==(entry.contentId??id))throw Error('invalid history');
 editCache.set(id,{entry,expires:Date.now()+60000});
}
async function readHistory(body,json){
 if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
 if(body.action==='history_list'){
  const result=await gasRequest('history_list',{knownIds:Array.isArray(body.knownIds)?body.knownIds:[]});
  if(result.ok){
   const pending=new Map(queue.entries().map(({board,...entry})=>[entry.id,entry]));
   result.entries=result.entries.map(entry=>pending.get(entry.id)??entry);
   result.deletedIds=result.deletedIds.filter(id=>!pending.has(id));
  }
  return json(200,result);
 }
 if(!validHistoryId(body.id))return json(400,{ok:false,error:'invalid history id'});
 const pending=queue.pending(body.id);
 if(pending)return json(200,{ok:true,entry:pending,editable:true,pending:true});
 const result=await gasRequest('history_get',{id:body.id,...(body.edit===true?{edit:true}:{})});
 if(result.ok&&body.edit===true&&result.editable===true){
  cacheEditableHistory(body.id,result.entry);
 }
 return json(200,result);
}
// Admit only the actual, still-current live baseline to the shared archive.
// GAS owns the atomic capacity/tombstone check. A distinct GAS action is
// essential: an older GAS deployment must reject, not silently prune history.
async function prepareHistoryEdit(body,json){
 if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
 if(!validHistoryId(body.id)||body.expectedContentId!==body.id)
  return json(400,{ok:false,error:'invalid history update'});
 const {id}=body,original=board,originalRev=rev;
 const currentError=()=>legacyFrozen()?'legacy writer fenced':board!==original||rev!==originalRev?'current board changed':deletingHistory||restoringHistory?'busy':null;
 if(!original||hash(original)!==id)return json(200,{ok:false,error:'current board changed'});
 if(deletingHistory||restoringHistory)return json(200,{ok:false,error:'busy'});
 try{
  const admission=await gasRequest('history_prepare_edit',{id,expectedContentId:id,rev:originalRev,board:original});
  const changed=currentError();
  if(changed)return json(200,{ok:false,error:changed});
  if(admission.ok===false)return json(200,admission);
  if(admission.ok!==true||admission.retained!==true||admission.entry?.id!==id||
     typeof admission.entry.rev!=='string'||!/^\d{1,13}$/.test(admission.entry.rev)||
     !validHistoryId(admission.entry.contentId??id))throw Error('invalid history admission');
  // Do not overwrite a concurrent edit of the newly admitted archive.
  const result=await gasRequest('history_get',{id,edit:true});
  const stale=currentError();
  if(stale)return json(200,{ok:false,error:stale});
  if(!result.ok)return json(200,result);
  if(result.editable!==true)return json(200,{ok:false,error:'history update disabled'});
  const pending=queue.pending(id);
  if(pending)return json(200,{ok:true,entry:pending,editable:true,pending:true});
  cacheEditableHistory(id,result.entry);
  return json(200,result);
 }catch{return json(502,{ok:false,error:'history preparation unconfirmed'});}
}
// Explicitly revive only a deleted history ID which is still the immutable
// live board. The confirmation binds both the live revision and the exact
// tombstone generation. All state/geometry sent to GAS comes from this server.
const validTombstone=value=>typeof value==='string'&&value!==key&&value!==viewToken&&/^(?:1|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(value);
// Only documented policy codes are exposed. Never forward arbitrary GAS data
// in a response to a request carrying the distributor's private write key.
const restorePolicyErrors=new Set(['busy','forbidden','history update disabled','history restore changed','history capacity','invalid id','invalid revision','invalid request']);
function restorePolicyError(result){
 if(!restorePolicyErrors.has(result.error))throw Error('invalid restore rejection');
 return {ok:false,error:result.error};
}
async function historyRestoreInfo(body,json){
 if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
 if(!validHistoryId(body.id))return json(400,{ok:false,error:'invalid history id'});
 const {id}=body,original=board,originalRev=rev;
 if(!original||hash(original)!==id)return json(200,{ok:false,error:'current board changed'});
 if(deletingHistory||restoringHistory)return json(200,{ok:false,error:'busy'});
 try{
  const result=await gasRequest('history_restore_info',{id,key});
  if(board!==original||rev!==originalRev)return json(200,{ok:false,error:'current board changed'});
  if(deletingHistory||restoringHistory)return json(200,{ok:false,error:'busy'});
  if(result.ok===false)return json(200,restorePolicyError(result));
  if(result.ok!==true||!validTombstone(result.tombstone))throw Error('invalid restore confirmation');
  return json(200,{ok:true,id,rev:originalRev,tombstone:result.tombstone});
 }catch{return json(502,{ok:false,error:'history restore confirmation unavailable'});}
}
async function restoreHistoryLive(body,json){
 if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
 if(!validHistoryId(body.id)||body.expectedContentId!==body.id||typeof body.expectedRev!=='string'||!validTombstone(body.expectedTombstone))
  return json(400,{ok:false,error:'invalid history restoration'});
 const {id}=body,original=board,originalRev=rev;
 if(!original||hash(original)!==id||body.expectedRev!==originalRev)return json(200,{ok:false,error:'current board changed'});
 if(deletingHistory||restoringHistory||historyEditsInFlight||queue.entries().length)return json(200,{ok:false,error:'busy'});
 restoringHistory=true;
 editCache.delete(id);
 try{
  const result=await gasRequest('history_restore_live',{id,expectedContentId:id,rev:originalRev,board:original,expectedTombstone:body.expectedTombstone,key});
  if(result.ok===false)return json(200,restorePolicyError(result));
  if(result.ok!==true||result.retained!==true||result.entry?.id!==id||result.entry.rev!==originalRev||result.entry.contentId!==undefined)
   throw Error('invalid history restoration');
  // GAS confirmed the raw same-ID archive. The next edit still uses normal
  // history_update CAS and fetches a fresh authorized snapshot if necessary.
  return json(200,{ok:true,retained:true,editable:true,entry:{id,rev:originalRev,board:original}});
 }catch{return json(502,{ok:false,error:'history restoration unconfirmed'});}
 finally{editCache.delete(id);restoringHistory=false;}
}
// A restore cannot overlap a mutation that is already awaiting GAS.
async function runHistoryEdit(fn,body,json){
 historyEditsInFlight++;
 try{return await fn(body,json);}finally{historyEditsInFlight--;}
}
async function updateHistory(body,json){
 if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
 if(!validHistoryId(body.id)||!validHistoryId(body.expectedContentId))
  return json(400,{ok:false,error:'invalid history update'});
 const next=validate(body.board);
 try{
  let entry=queue.pending(body.id);
  if(!entry){
   const cached=editCache.get(body.id);
   if(cached&&cached.expires>Date.now()&&(cached.entry.contentId??cached.entry.id)===body.expectedContentId)entry=cached.entry;
  }
  if(!entry){
   const result=await gasRequest('history_get',{id:body.id,edit:true});
   if(!result.ok)return json(200,result);
   if(result.editable!==true)return json(200,{ok:false,error:'history update disabled'});
   entry=result.entry;
   if(entry?.id!==body.id||hash(validate(entry.board))!==(entry.contentId??body.id))throw Error('invalid history');
  }
  if(restoringHistory)return json(409,{ok:false,error:'history restoration in progress'});
  if(deletingHistory)return json(409,{ok:false,error:'history deletion in progress'});
  if(legacyFrozen())return json(409,{ok:false,error:'legacy writer fenced'});
  const result=queue.accept(entry,body.expectedContentId,next);
  editCache.delete(body.id);
  return json(200,result);
 }catch{return json(502,{ok:false,error:'history update unconfirmed'});}
}
async function deleteHistory(body,json){
  if(body.key!==key&&body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
  if(!validHistoryId(body.id))return json(400,{ok:false,error:'invalid history id'});
  if(restoringHistory)return json(409,{ok:false,error:'history restoration in progress'});
  if(deletingHistory||queue.entries().length)return json(409,{ok:false,error:'history synchronization in progress'});
  if(body.expectedRev!==undefined&&body.expectedRev!==rev)return json(409,{ok:false,error:'current board changed'});
  deletingHistory=true;
  const id=body.id;
  let replaced=false;
  try{
    if(!board)return json(409,{ok:false,error:'current board unavailable'});
    const liveId=hash(board);
    const list=await lookupHistory(id);
    if(legacyFrozen())return json(409,{ok:false,error:'legacy writer fenced'});
    if(list.deletedIds.includes(id)&&id!==liveId){
      inserts=inserts.filter(x=>x.id!==id);
      return json(200,{ok:true,id,deleted:true,duplicate:true,replaced:false,rev});
    }
    const entry=list.entries.find(e=>e.id===id);
    if(id!==liveId&&!entry&&!inserts.some(e=>e.id===id))return json(404,{ok:false,error:'history not found'});
    if(id===liveId){
      if(entry?.contentId!==undefined)return json(409,{ok:false,error:'live and edited history share this id'});
      // The previous arrow excludes queued slides newer than the live revision.
      const previous=list.entries.filter(e=>e.id!==id&&!(e.inserted&&Number(e.rev)>Number(rev)))
        .sort((a,b)=>Number(b.rev)-Number(a.rev)||a.id.localeCompare(b.id))[0];
      if(!previous)return json(409,{ok:false,error:'no previous figure'});
      const got=await gasHistory('history_get',{id:previous.id});
      const next=validate(got.entry?.board);
      const expected=got.entry?.contentId===undefined?previous.id:got.entry.contentId;
      if(got.entry?.id!==previous.id||!validHistoryId(expected)||hash(next)!==expected)throw Error('invalid replacement');
      if(expected===liveId)return json(409,{ok:false,error:'replacement is same board'});
      // If no viewer archived the current figure yet, retain it until the
      // replacement and deletion are confirmed, so a retry can find the ID.
      if(!entry&&!list.deletedIds.includes(id)){
        const archived=await gasHistory('history_put',{rev,board});
        if(archived.retained!==true||archived.entry?.id!==id)throw Error('current figure not archived');
      }
      // Save the replacement before tombstoning the current figure. If the
      // archive fails, report the partial result; retrying the same ID is safe.
      saveCurrent(next);
      replaced=true;
    }
    const result=await gasHistory('history_delete',{id});
    if(result.deleted!==true)throw Error('history deletion unconfirmed');
    inserts=inserts.filter(x=>x.id!==id);
    return json(200,{ok:true,id,deleted:true,replaced,rev});
  }catch{
    return json(502,{ok:false,id,error:'history deletion unconfirmed',replaced,rev});
  }finally{deletingHistory=false;}
}

setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch {} } }, 25000);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', 'https://freddiefujiwara.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  if (req.method === 'GET' && url.searchParams.get('t') !== viewToken) return json(404, { ok: false, error: 'not found' });
  if (req.method === 'GET' && url.pathname.endsWith('/events')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (board) res.write(`data: ${payload()}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'GET') {
    if (!board) return json(200, { ok: false, error: 'empty' });
    if (url.searchParams.get('after') === rev) return json(200, { ok: true, rev, unchanged: true });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(payload());
  }
  if (req.method === 'POST') {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 220000) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = JSON.parse(raw);
        if(body.action==='transport_mode'){
          if(body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
          const response=transportMode(legacyFrozen()?'frozen':'legacy',transportScope);return json(response.ok?200:409,response);
        }
        if (body.action === 'read_view') {
          if (typeof body.token !== 'string' || body.token !== viewToken) return json(403, {ok:false,error:'forbidden'});
          const pending=Number.isSafeInteger(body.insertAfter)?inserts.filter(x=>Number(x.rev)>body.insertAfter):[];
          if (body.after === rev) return json(200, {ok:true,rev,unchanged:true,...(pending.length?{inserts:pending}:{}),...displayState(body.displayAfter),...historyState(body.historyAfter)});
          return json(200, {ok:true,rev,board,serverTime:Date.now(),...(pending.length?{inserts:pending}:{}),...displayState(body.displayAfter),...historyState(body.historyAfter)});
        }
        if(['history_get','history_list'].includes(body.action))return await readHistory(body,json);
        if(legacyFrozen()){
          const viewerOnly=['history_prepare_edit','history_restore_info','history_restore_live','history_update','write_view','publish_view','prepare_history_delete'].includes(body.action);
          const shared=['delete_history','insert_history','show_history'].includes(body.action);
          const authorized=viewerOnly?body.token===viewToken:shared?body.key===key||body.token===viewToken:body.key===key;
          return authorized?json(409,{ok:false,error:'legacy writer fenced'}):json(403,{ok:false,error:'forbidden'});
        }
        if(body.action==='delete_history')return await deleteHistory(body,json);
        if(body.action==='history_prepare_edit')return await runHistoryEdit(prepareHistoryEdit,body,json);
        if(body.action==='history_restore_info')return await historyRestoreInfo(body,json);
        if(body.action==='history_restore_live')return await restoreHistoryLive(body,json);
        if(restoringHistory&&body.action!=='show_history')return json(409,{ok:false,error:'history restoration in progress'});
        // Serialize all live mutations against an in-flight archive deletion.
        // Reads and display-only commands may continue.
        if(deletingHistory&&body.action!=='show_history')return json(409,{ok:false,error:'history deletion in progress'});
        if(body.action==='history_update')return await runHistoryEdit(updateHistory,body,json);
        if(body.action==='insert_history'){
          if(body.key!==key&&body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
          const next=validate(body.board),digest=hash(next);
          const insertRev=String(Math.max(Date.now(),Number(rev)+1,...inserts.map(x=>Number(x.rev)+1)));
          const item={action:'insert_history',id:digest,rev:insertRev,board:next};
          inserts=[...inserts.filter(x=>x.id!==digest),item].slice(-20);
          const msg=`data: ${JSON.stringify(item)}\n\n`;
          for(const res of clients){try{res.write(msg);}catch{}}
          return json(200,{ok:true,inserted:true,id:digest,rev:insertRev});
        }
        if(body.action==='show_history'){
          if(body.key!==key&&body.token!==viewToken)return json(403,{ok:false,error:'forbidden'});
          if(typeof body.id!=='string'||!/^[a-f0-9]{64}$/.test(body.id))return json(400,{ok:false,error:'invalid history id'});
          broadcastDisplay(body.id);
          return json(200,{ok:true,id:body.id,cursor:displayCursor});
        }
        // The same authenticated viewer already has write_view permission in GAS.
        // Accept it here explicitly so history selection need not pass via GAS.
        const authorized = ['write_view','publish_view','prepare_history_delete'].includes(body.action)
          ? typeof body.token === 'string' && body.token === viewToken
          : typeof body.key === 'string' && body.key === key;
        if (!authorized) return json(403, { ok: false, error: 'forbidden' });
        if(body.action==='prepare_history_delete'){
          if(queue.entries().length)return json(409,{ok:false,error:'history synchronization in progress'});
          if(typeof body.id!=='string'||!/^[a-f0-9]{64}$/.test(body.id)||typeof body.expectedRev!=='string')return json(400,{ok:false,error:'invalid delete'});
          if(body.expectedRev!==rev)return json(409,{ok:false,error:'current board changed'});
          if(!board||hash(board)!==body.id)return json(200,{ok:true,rev,replaced:false});
          if(!body.board)return json(409,{ok:false,error:'replacement required'});
          // Older browser bundles can request a live replacement for a URL
          // now occupied by an edited archive. Fail closed in that case.
          let list;
          historyEditsInFlight++;
          try{list=await lookupHistory(body.id);}catch{return json(502,{ok:false,error:'history unavailable'});}
          finally{historyEditsInFlight--;}
          if(deletingHistory||body.expectedRev!==rev)return json(409,{ok:false,error:'current board changed'});
          if(list.entries.some(e=>e.id===body.id&&e.contentId!==undefined))return json(409,{ok:false,error:'live and edited history share this id'});
        }
        const next = validate(body.board);
        const currentTime=Date.now(), digest=hash(next);
        if(body.action==='prepare_history_delete'&&digest===body.id)return json(400,{ok:false,error:'replacement is same board'});
        if(body.action==='publish_view'){
          if(typeof body.postId!=='string'||!/^[a-f0-9-]{36}$/i.test(body.postId)||!Number.isSafeInteger(body.submittedAt)||body.submittedAt<=0||body.submittedAt>currentTime+60000)return json(400,{ok:false,error:'invalid post'});
          if(lastPost?.postId===body.postId){
            if(lastPost.hash!==digest||lastPost.submittedAt!==body.submittedAt)return json(409,{ok:false,error:'post id conflict'});
            return json(200,{ok:true,rev,duplicate:true});
          }
          if(body.submittedAt<=(lastPost?.submittedAt??Number(rev)))return json(200,{ok:true,rev,superseded:true});
        }
        saveCurrent(next,body.action==='publish_view'?body.postId:null,body.action==='publish_view'?body.submittedAt:currentTime);
        return json(200, { ok: true, rev,...(body.action==='prepare_history_delete'?{replaced:true}:{}) });
      } catch { return json(400, { ok: false, error: 'invalid request' }); }
    });
    return;
  }
  json(404, { ok: false, error: 'not found' });
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`whiteboard-server on 127.0.0.1:${PORT}`);
  // A losing process cannot start projecting an old queue before port ownership.
  if(!legacyFrozen())queue.kick();
});

