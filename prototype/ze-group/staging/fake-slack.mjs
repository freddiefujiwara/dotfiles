#!/usr/bin/env node
// Staging-only stand-in for Slack conversations.replies (no real Slack token needed).
// Listens on 127.0.0.1 only. Control (same port, localhost):
//   POST /_ctl/post   {ts, thread_ts, text, user?, bot_id?}   add a message
//   POST /_ctl/delete {ts}                                    remove it (deleted in Slack)
//   POST /_ctl/edit   {ts, text, edited_ts}                   edit it
//   POST /_ctl/fail   {mode: null|429|"error"|"partial"}       inject failures
//   GET  /_ctl/stats                                          {calls}
//   node fake-slack.mjs <port> <token>
import http from 'node:http';

const [port, token] = process.argv.slice(2);
if (!port || !token) { process.stderr.write('usage: fake-slack.mjs <port> <token>\n'); process.exit(1); }
const messages = new Map();
let fail = null, calls = 0;
const send = (res, code, obj, headers = {}) => { res.writeHead(code, {'content-type': 'application/json', ...headers}); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => r(s ? JSON.parse(s) : {})); });

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/_ctl/')) {
    const b = req.method === 'POST' ? await body(req) : {};
    if (u.pathname === '/_ctl/post') messages.set(b.ts, {ts: b.ts, thread_ts: b.thread_ts, text: b.text, user: b.user ?? 'U0STAGING01', ...(b.bot_id ? {bot_id: b.bot_id} : {})});
    else if (u.pathname === '/_ctl/delete') messages.delete(b.ts);
    else if (u.pathname === '/_ctl/edit') Object.assign(messages.get(b.ts), {text: b.text, edited: {ts: b.edited_ts}});
    else if (u.pathname === '/_ctl/fail') fail = b.mode ?? null;
    return send(res, 200, {ok: true, calls, messages: messages.size});
  }
  calls += 1;
  if (u.pathname !== '/conversations.replies') return send(res, 404, {ok: false});
  if (req.headers.authorization !== `Bearer ${token}`) return send(res, 200, {ok: false, error: 'invalid_auth'});
  if (fail === 429) return send(res, 429, {ok: false}, {'retry-after': '30'});
  if (fail === 'error') return send(res, 200, {ok: false, error: 'internal_error'});
  const thread = u.searchParams.get('ts'), oldest = u.searchParams.get('oldest');
  const all = [...messages.values()].filter(m => m.ts === thread || m.thread_ts === thread)
    .filter(m => m.ts === thread || !oldest || Number(m.ts) >= Number(oldest)).sort((a, b) => Number(a.ts) - Number(b.ts));
  if (fail === 'partial') return send(res, 200, {ok: true, messages: all.slice(0, 1), has_more: true});
  const start = Number(u.searchParams.get('cursor') ?? 0), size = 2;
  const more = start + size < all.length;
  send(res, 200, {ok: true, messages: all.slice(start, start + size), has_more: more, response_metadata: {next_cursor: more ? String(start + size) : ''}});
}).listen(Number(port), '127.0.0.1');
