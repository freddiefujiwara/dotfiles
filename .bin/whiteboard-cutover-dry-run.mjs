#!/usr/bin/env node
// Explicit private synthetic JSON file; no default location, no mutation or activation.
import fs from 'node:fs';
import path from 'node:path';
import {previewCutover,verifyCutover,CutoverRehearsalError} from '../prototype/whiteboard/production-cutover-dry-run.mjs';

import {UnifiedMigrationError} from '../prototype/whiteboard/prepare-unified-migration.mjs';

try{
 const [action,file,...extra]=process.argv.slice(2);
 if(extra.length||!['--preview','--verify'].includes(action)||typeof file!=='string'||!path.isAbsolute(file))throw Error('explicit synthetic JSON file required');
 const real=fs.realpathSync(file),stat=fs.statSync(real);
 if(real!==file||!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.size>64*1024*1024)throw Error('private synthetic JSON file required');
 const input=JSON.parse(fs.readFileSync(real,'utf8'));
 const report=(action==='--preview'?previewCutover:verifyCutover)(input);
 process.stdout.write(JSON.stringify(report,null,2)+'\n');
}catch(error){
 // Only the known model/contract diagnostic, never an untrusted exception or data.
 const reason=error instanceof CutoverRehearsalError?error.message:error instanceof UnifiedMigrationError?error.code:null;
 process.stderr.write('synthetic cutover dry-run refused'+(reason?': '+reason:'')+'\n');process.exitCode=1;
}
