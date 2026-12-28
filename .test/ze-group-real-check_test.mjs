import test from 'node:test';
import assert from 'node:assert/strict';
import {compareThread, guard} from '../prototype/ze-group/staging/real-check.mjs';

const row = (seq, slack_ts, deleted_at = null) => ({seq, slack_ts, deleted_at});

test('compareThread: identical thread has no missing, extra or duplicate rows', () => {
  const rows = [row(1, '1798456970.956059'), row(2, '1798456976.265139')];
  const slack = [{ts: '1798456970.956059'}, {ts: '1798456976.265139'}];
  assert.deepEqual(compareThread(rows, slack), {slack: 2, ledger: 2, missing: [], extra: [], dup_ts: 0, seq_ascending: true});
});

test('compareThread: reports missing, extra, duplicate and out-of-order rows', () => {
  const rows = [row(2, '1798456970.956059'), row(1, '1798456970.956059'), row(3, '1798450000.000100')];
  const slack = [{ts: '1798456970.956059'}, {ts: '1798456976.265139'}];
  const c = compareThread(rows, slack);
  assert.deepEqual(c.missing, ['1798456976.265139']);
  assert.deepEqual(c.extra, ['1798450000.000100']);
  assert.equal(c.dup_ts, 1);
  assert.equal(c.seq_ascending, false);
});

test('compareThread: tombstoned rows and Slack tombstones are not counted as live', () => {
  const rows = [row(1, '1798456970.956059'), row(2, '1798456976.265139', '2026-12-28T00:00:00Z')];
  const slack = [{ts: '1798456970.956059'}, {ts: '1798456976.265139', subtype: 'tombstone'}, {ts: 'bad'}];
  const c = compareThread(rows, slack);
  assert.equal(c.slack, 1);
  assert.equal(c.ledger, 1);
  assert.deepEqual(c.missing, []);
});

test('guard: only runs when the instance is pinned to exactly the target channel and one room', () => {
  const ok = {allowChannels: ['C0D0JKCTXJS'], allowRooms: ['d01c1641bd1d4fe946e4172b1d5634ad']};
  assert.doesNotThrow(() => guard(ok, 'C0D0JKCTXJS', '1798456970.956059'));
  assert.throws(() => guard(ok, 'C0CTWK6QRNX', '1798456970.956059'), /exactly the target channel/);
  assert.throws(() => guard({...ok, allowChannels: ['C0D0JKCTXJS', 'C0CTWK6QRNX']}, 'C0D0JKCTXJS', '1798456970.956059'), /exactly the target channel/);
  assert.throws(() => guard({...ok, allowRooms: [...ok.allowRooms, '0'.repeat(32)]}, 'C0D0JKCTXJS', '1798456970.956059'), /one room/);
  assert.throws(() => guard(ok, 'C0D0JKCTXJS', 'nope'), /thread_ts invalid/);
});
