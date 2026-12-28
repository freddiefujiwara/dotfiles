// Browser-side subscription (framework-free, injectable for tests).
// Holds last_seq; on every SSE head notice (or reconnect) it pages
// GET messages?after_seq=last_seq until has_more is false. Never calls GAS.
export function createSubscriber({fetchPage, onChange = () => {}}) {
  let lastSeq = 0, running = null;
  const rows = new Map(); // `${channel_id}:${slack_ts}` -> row

  let again = false;
  async function catchUp() {
    // A head notice that arrives mid-run triggers one more pass, so it is never lost.
    if (running) { again = true; return running; }
    running = (async () => {
      for (;;) {
        again = false;
        const page = await fetchPage(lastSeq, 50);
        if (!page?.ok) throw Error('read failed');
        for (const r of page.messages) rows.set(`${r.channel_id}:${r.slack_ts}`, r);
        if (page.messages.length) onChange(view());
        lastSeq = page.next_seq;
        if (!page.has_more && !again) break;
      }
    })();
    try { await running; } finally { running = null; }
  }

  async function onHead(seq) { if (seq > lastSeq) await catchUp(); }
  // Ordered by Slack timestamp (thread order); tombstones stay visible as deleted.
  const view = () => [...rows.values()].sort((a, b) => Number(a.slack_ts) - Number(b.slack_ts));
  return {catchUp, onHead, view, get lastSeq() { return lastSeq; }};
}
