import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const entry=new URL('../.bin/whiteboard-server.mjs',import.meta.url);
test('retired legacy executable fails closed even with otherwise valid old setup',t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'whiteboard-retired-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const dir=path.join(home,'.local/share/whiteboard'),config=path.join(home,'.config/whiteboard');
 fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(config,{recursive:true});
 const files={
  [path.join(dir,'board.json')]:'{"synthetic":"board"}',
  [path.join(dir,'history-outbox.json')]:'[{"synthetic":"pending"}]',
  [path.join(config,'write-key')]:'k'.repeat(40),
  [path.join(config,'view-token')]:'v'.repeat(40),
 };
 for(const [name,value] of Object.entries(files))fs.writeFileSync(name,value,{mode:0o600});
 const snapshot=()=>Object.fromEntries(Object.keys(files).map(name=>[name,{bytes:fs.readFileSync(name,'utf8'),mtime:fs.statSync(name).mtimeMs}]));
 const before=snapshot();
 for(const frozen of [undefined,'1']){
  const env={PATH:process.env.PATH,HOME:home,WHITEBOARD_HISTORY_ENDPOINT:'http://127.0.0.1:1/'};
  if(frozen!==undefined)env.WHITEBOARD_LEGACY_WRITE_FROZEN=frozen;
  const result=spawnSync(process.execPath,[entry.pathname],{env,encoding:'utf8',timeout:3000});
  assert.equal(result.status,1,result.stderr);assert.equal(result.stdout,'');
  assert.match(result.stderr,/legacy writer retired/);
  assert.deepEqual(snapshot(),before);
 }
});
