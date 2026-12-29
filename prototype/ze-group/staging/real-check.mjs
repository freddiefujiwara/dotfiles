#!/usr/bin/env node
// Read-only QA against the real Slack API for one existing test thread (no posting, no _ctl).
// Prints counts / ts lists / verdicts only: never message bodies, tokens or secrets.
//
//   node real-check.mjs <config.json> <viewer-token-file> <phase> <channel_id> <thread_ts> [expect_head_seq]
//
// phases:
//   watch          register the watch (HMAC), re-register (idempotent), deny unsigned / other room /
//                  other channel, then compare the ledger with a direct full Slack read
//   sse            connect SSE, disconnect, reconnect; resume with after_seq loses / duplicates nothing
//   after-restart  same comparison after `systemctl --user restart ze-group@staging`; head_seq unchanged
//
// Guard: runs only when the instance is pinned to exactly the given channel, so a mistyped
// argument cannot widen what is read.
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {sign} from '../auth.mjs';
import {loadConfig} from '../service.mjs';
import {readWholeThread, slackWebReplies, authorResolver} from '../migrate.mjs';

import {fromSlack} from '../slack-collect.mjs';

const TS = /^\d{10}\.\d{6}$/;

// Ledger rows vs. Slack messages, by slack_ts. Pure: unit-tested without the network.
export function compareThread(rows, slackMessages, config = null) {
  const live = rows.filter(r => !r.deleted_at).map(r => r.slack_ts);
  const source = slackMessages.filter(m => TS.test(m?.ts ?? '') && !['tombstone', 'message_deleted'].includes(m.subtype));
  const expected = config ? source.map(message => fromSlack({room_id:config.allowRooms[0],channel_id:config.allowChannels[0],message,authorOf:authorResolver(config.authors)})).filter(Boolean) : null;
  const want = expected ? expected.map(m => m.slack_ts) : source.map(m => m.ts);
  const byTs = new Map(rows.filter(r => !r.deleted_at).map(r => [r.slack_ts,r]));
  const extraChecks = expected ? {
    source_records: source.length,
    author_counts: Object.fromEntries(['user','muse','instinct','duet'].map(author => [author, expected.filter(row => row.author === author).length])),
    author_mismatch: expected.filter(row => byTs.has(row.slack_ts) && byTs.get(row.slack_ts).author !== row.author).length,
    body_mismatch: expected.filter(row => byTs.has(row.slack_ts) && byTs.get(row.slack_ts).body !== row.body).length,
  } : {};
  const have = new Set(live), need = new Set(want);
  return {
    ...extraChecks,
    slack: want.length,
    ledger: live.length,
    missing: want.filter(t => !have.has(t)),
    extra: live.filter(t => !need.has(t)),
    dup_ts: live.length - have.size,
    seq_ascending: rows.every((r, i, a) => !i || a[i - 1].seq < r.seq),
  };
}

export function guard(config, channel, thread) {
  if (!TS.test(thread ?? '')) throw Error('thread_ts invalid');
  if (config.allowChannels.length !== 1 || config.allowChannels[0] !== channel) throw Error('instance must allow exactly the target channel');
  if (config.allowRooms.length !== 1) throw Error('instance must allow exactly one room');
}

async function main(argv) {
  const [cfgFile, tokenFile, phase, channel, thread, expectHead] = argv;
  const {config, secrets} = loadConfig(cfgFile);
  guard(config, channel, thread);
  const view = fs.readFileSync(tokenFile, 'utf8').trim();
  const ROOM = config.allowRooms[0], ZE = `http://127.0.0.1:${config.listenPort}`;
  const out = o => console.log(JSON.stringify({phase, real_slack: config.slackApiBase === 'https://slack.com/api', ...o}));
  const watchBody = {room_id: ROOM, channel_id: channel, thread_ts: thread};

  async function gas(method, p, obj) {
    const body = obj ? JSON.stringify(obj) : '';
    const timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString('hex');
    const r = await fetch(ZE + p, {method, body: body || undefined, headers: {'x-ze-timestamp': String(timestamp), 'x-ze-nonce': nonce,
      'x-ze-signature': sign({secret: secrets.hmacSecret, method, path: p, timestamp, nonce, body})}});
    return {status: r.status, json: await r.json()};
  }
  const list = async (after = 0) => (await fetch(`${ZE}/rooms/${ROOM}/messages?after_seq=${after}&limit=200`, {headers: {authorization: `Bearer ${view}`}})).json();
  // One direct full read (limit 200, cursor-followed) for the comparison.
  const slackNow = () => readWholeThread({slackReplies: slackWebReplies(secrets.slackToken, fetch, config.slackApiBase), channel, ts: thread});
  const compare = async () => { const l = await list(); return {head_seq: l.head_seq, ...compareThread(l.messages, await slackNow(), config)}; };

  if (phase === 'watch') {
    const w = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
    const again = await gas('POST', `/rooms/${ROOM}/watch`, watchBody);
    const unsigned = (await fetch(`${ZE}/rooms/${ROOM}/watch`, {method: 'POST', body: JSON.stringify(watchBody)})).status;
    const otherRoom = (await gas('POST', `/rooms/${'0'.repeat(32)}/watch`, {...watchBody, room_id: '0'.repeat(32)})).status;
    const otherChannel = await gas('POST', `/rooms/${ROOM}/watch`, {...watchBody, channel_id: 'C0CTWK6QRNX'});
    const noViewer = (await fetch(`${ZE}/rooms/${ROOM}/messages`)).status;
    out({watch: w.status, reconcile: w.json.reconcile, rewatch_head: again.json.reconcile?.head_seq,
      deny: {unsigned, other_room: otherRoom, other_channel: [otherChannel.status, otherChannel.json.error], no_viewer: noViewer},
      ...(await compare())});
  } else if (phase === 'sse') {
    const head = (await list()).head_seq;
    const ids = [];
    for (let i = 0; i < 2; i++) { // connect, drop, reconnect
      const ac = new AbortController();
      const res = await fetch(`${ZE}/rooms/${ROOM}/events`, {headers: {authorization: `Bearer ${view}`}, signal: ac.signal});
      const first = new TextDecoder().decode((await res.body.getReader().read()).value);
      ids.push(Number(/id: (\d+)/.exec(first)?.[1]));
      ac.abort();
    }
    const resumed = await list(ids[1]);
    out({head_seq: head, sse_ids: ids, resumed_rows_after_reconnect: resumed.messages.length, has_more: resumed.has_more,
      unauthorized_sse: (await fetch(`${ZE}/rooms/${ROOM}/events`)).status, ...(await compare())});
  } else if (phase === 'after-restart') {
    const c = await compare();
    const h = await (await fetch(`${ZE}/healthz`)).json();
    out({health: h, head_unchanged: expectHead === undefined ? null : c.head_seq === Number(expectHead), ...c});
  } else {
    throw Error('unknown phase');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(e => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
