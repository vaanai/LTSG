// Tells Grok Bot when something might be worth telling the owner. Grok Bot
// decides whether to bother him now, later or not at all; the box just sends
// what matters, merged so a busy item doesn't become a stream of pings.
import { createHmac } from 'node:crypto';
import type { Hq } from '../engine/hq.ts';
import { ownerPresent, log } from '../engine/hq.ts';
import type { HqEvent, Importance, Decision } from '../types.ts';
import { deskLink } from '../api/text.ts';

export type FetchFn = typeof fetch;

export interface GrokbotOptions {
  fetch?: FetchFn;
  mergeWindowMs?: number;     // notable events about one item within this window become one message
  retryDelaysMs?: number[];   // waits between the 3 tries
  timeoutMs?: number;
  alarmEveryMs?: number;      // "Grok Bot unreachable" at most this often
}

const RANK: Record<Importance, number> = { info: 0, notable: 1, needs_owner: 2, alarm: 3 };

interface Batch { events: HqEvent[]; timer: NodeJS.Timeout }

export interface Notifier {
  stop(): void;
  flush(): Promise<void>;     // send anything waiting now (tests, shutdown)
}

export function startGrokbot(hq: Hq, opts: GrokbotOptions = {}): Notifier {
  const doFetch = opts.fetch ?? fetch;
  const windowMs = opts.mergeWindowMs ?? 60_000;
  const delays = opts.retryDelaysMs ?? [1_000, 5_000];
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const alarmEveryMs = opts.alarmEveryMs ?? 3600_000;

  const batches = new Map<string, Batch>();
  let chain: Promise<void> = Promise.resolve(); // send in order, one at a time
  let failsInARow = 0;
  let lastAlarmAt = 0;
  let stopped = false;

  function wanted(ev: HqEvent): boolean {
    const s = hq.settings.grokbot;
    if (!s.enabled || !hq.secrets.grokbotWebhookUrl || ev.type.startsWith('grokbot.')) return false;
    if (RANK[ev.importance] < RANK[s.min_importance]) return false;
    if (ev.importance === 'alarm') return true;
    if (ownerPresent(hq)) return false; // he's at the desk and sees it there
    if (hq.store.getKv('quiet') === '1' && ev.importance !== 'needs_owner') return false;
    return true;
  }

  function onEvent(ev: HqEvent): void {
    if (stopped || !wanted(ev)) return;
    const key = ev.item_id ? `item:${ev.item_id}` : `event:${ev.id}`;
    const batch = batches.get(key);
    if (ev.importance === 'notable') {
      if (batch) { batch.events.push(ev); return; }
      const timer = setTimeout(() => release(key), windowMs);
      timer.unref();
      batches.set(key, { events: [ev], timer });
      return;
    }
    // needs_owner and alarm go now, carrying anything already waiting about the same item.
    const events = batch ? [...batch.events, ev] : [ev];
    if (batch) { clearTimeout(batch.timer); batches.delete(key); }
    queue(events);
  }

  function release(key: string): void {
    const batch = batches.get(key);
    if (!batch) return;
    batches.delete(key);
    clearTimeout(batch.timer);
    queue(batch.events);
  }

  function queue(events: HqEvent[]): void {
    const payload = buildPayload(hq, events);
    chain = chain.then(() => send(payload)).catch(err => log('warn', 'grokbot send failed', err instanceof Error ? err.message : err));
  }

  async function send(payload: Record<string, unknown>): Promise<void> {
    const url = hq.secrets.grokbotWebhookUrl;
    if (!url) return;
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'hq-box' };
    // Signed with GROKBOT_TOKEN so Grok Bot can tell the message is really from the box.
    if (hq.secrets.grokbotToken) {
      headers['X-HQ-Signature-256'] = 'sha256=' + createHmac('sha256', hq.secrets.grokbotToken).update(body).digest('hex');
    }
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 1000);
      try {
        const res = await doFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) { failsInARow = 0; return; }
        lastErr = `HTTP ${res.status}`;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) break; // it won't get better by retrying
      } catch (err) {
        lastErr = err instanceof Error ? err.name : 'error';
      }
    }
    failsInARow++;
    log('warn', `grokbot: message not delivered (${lastErr}); ${failsInARow} in a row`);
    if (failsInARow >= 3 && Date.now() - lastAlarmAt >= alarmEveryMs) {
      lastAlarmAt = Date.now();
      hq.bus.emit({
        type: 'grokbot.unreachable', importance: 'alarm', actor: 'box',
        summary: `Grok Bot hasn't answered ${failsInARow} messages in a row (${lastErr}). Updates are waiting on the desk.`,
        data: { fails_in_a_row: failsInARow, last_error: lastErr },
      });
    }
  }

  const off = hq.bus.on(onEvent);
  return {
    stop(): void {
      stopped = true;
      off();
      for (const b of batches.values()) clearTimeout(b.timer);
      batches.clear();
    },
    async flush(): Promise<void> {
      for (const key of [...batches.keys()]) release(key);
      await chain;
    },
  };
}

export function buildPayload(hq: Hq, events: HqEvent[]): Record<string, unknown> {
  const last = events[events.length - 1];
  const top = events.reduce((a, e) => (RANK[e.importance] > RANK[a] ? e.importance : a), 'info' as Importance);
  const lines = [...new Set(events.map(e => e.summary.trim()).filter(Boolean))];
  const project = last.project_id ? hq.store.getProject(last.project_id) : null;
  const prefix = project ? `${project.name}: ` : '';
  const text = prefix + (lines.length <= 1 ? lines[0] ?? last.type : lines.join('; '));
  const payload: Record<string, unknown> = {
    event: last,
    text,
    importance: top,
    decision: top === 'needs_owner' || top === 'alarm' ? decisionFor(hq, events) : null,
    desk_url: deskLink(hq, last.item_id),
    reply_with: 'POST /api/bot/answer',
  };
  if (events.length > 1) payload.events = events;
  return payload;
}

function decisionFor(hq: Hq, events: HqEvent[]): Record<string, unknown> | null {
  let d: Decision | null = null;
  for (const e of [...events].reverse()) {
    const id = Number(e.data?.decision_id);
    if (Number.isInteger(id) && id > 0) { d = hq.store.getDecision(id); if (d) break; }
  }
  const last = events[events.length - 1];
  if (!d && last.item_id) d = hq.store.listDecisions({ status: 'open', item_id: last.item_id, limit: 1 })[0] ?? null;
  if (!d || d.status !== 'open') return null;
  const choices = d.options.map((o, i) => ({ n: i + 1, key: o.key, label: o.label }));
  const def = choices.find(c => c.key === d.default_key);
  return { id: d.id, question: d.question, choices, default: def ? def.n : null };
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
