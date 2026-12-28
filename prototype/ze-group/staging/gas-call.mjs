#!/usr/bin/env node
// Signed call as GAS would make it (HMAC headers), for staging checks and as a reference
// for the GAS side (05). Prints status + JSON reply; the secret is read from the instance's
// secrets file and never printed.
//   node gas-call.mjs <config.json> <METHOD> <path> [json-body]
import {randomBytes} from 'node:crypto';
import {sign} from '../auth.mjs';
import {loadConfig} from '../service.mjs';

const [cfg, method, p, body = ''] = process.argv.slice(2);
const {config, secrets} = loadConfig(cfg);
const timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString('hex');
const res = await fetch(`http://${config.listenHost ?? '127.0.0.1'}:${config.listenPort}${p}`, {method, body: body || undefined, headers: {
  'content-type': 'application/json', 'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
  'x-ze-signature': sign({secret: secrets.hmacSecret, method, path: p, timestamp, nonce, body})}});
process.stdout.write(`${res.status} ${await res.text()}\n`);
