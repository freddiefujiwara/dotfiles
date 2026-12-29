// F series: production-shaped staging run (fake Slack + fake GAS) passes end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prototype', 'ze-group', 'staging', 'e2e-f.mjs');

test('e2e-f: F1-F11 pass and print no secrets', {timeout: 120000}, () => {
  const out = execFileSync(process.execPath, [script], {encoding: 'utf8', timeout: 110000});
  const r = JSON.parse(out);
  assert.equal(r.pass, true, out);
  assert.equal(r.total, 11);
  assert.doesNotMatch(out, /xox[bp]-|hmacSecret/);
});
