// The alarm channel: a separate Telegram bot, so alarms still reach the
// owner when Grok Bot (or anything else) is down. Kept short and rare.
import type { Hq } from '../engine/hq.ts';
import { log } from '../engine/hq.ts';
import { now } from '../store/db.ts';
import type { HqEvent } from '../types.ts';
import { deskLink, oneLine } from '../api/text.ts';

export type FetchFn = typeof fetch;

export interface AlarmOptions {
  fetch?: FetchFn;
  telegramBase?: string;   // tests point this at a local fake
  perItemMs?: number;      // at most one alarm per item (or per kind of alarm) in this window
}

// Sends one Telegram message. Never logs the URL: it contains the bot token.
export async function sendTelegram(
  token: string, chatId: string, text: string,
  opts: { fetch?: FetchFn; base?: string; tries?: number } = {},
): Promise<boolean> {
  const doFetch = opts.fetch ?? fetch;
  const url = `${opts.base ?? 'https://api.telegram.org'}/bot${token}/sendMessage`;
  const body = JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true });
  const tries = opts.tries ?? 3;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, 2000 * i));
    try {
      const res = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return true;
      log('warn', `telegram: HTTP ${res.status}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
    } catch (err) {
      log('warn', `telegram: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
  return false;
}

export function alarmText(hq: Hq, ev: HqEvent): string {
  return `HQ alarm: ${oneLine(ev.summary, 500)}\n${deskLink(hq, ev.item_id)}`;
}

export function startAlarms(hq: Hq, opts: AlarmOptions = {}): { stop(): void } {
  const perItemMs = opts.perItemMs ?? 15 * 60_000;
  const lastSent = new Map<string, number>();

  const off = hq.bus.on(ev => {
    if (ev.importance !== 'alarm' || !hq.settings.alarm.telegram) return;
    const token = hq.secrets.telegramBotToken;
    const chat = hq.secrets.telegramChatId;
    if (!token || !chat) return;
    const key = ev.item_id ? `item:${ev.item_id}` : `type:${ev.type}`;
    const t = Date.now();
    if (t - (lastSent.get(key) ?? 0) < perItemMs) return;
    lastSent.set(key, t);
    if (lastSent.size > 1000) for (const [k, v] of lastSent) if (t - v >= perItemMs) lastSent.delete(k);
    return sendTelegram(token, chat, alarmText(hq, ev), { fetch: opts.fetch, base: opts.telegramBase }).then(ok => {
      if (!ok) log('error', 'alarm could not be sent to Telegram');
    });
  });
  return { stop: off };
}

// Writes kv 'heartbeat_at' on a timer so the watchdog (and the desk) can see
// the box's loop is alive, not just its port.
export function startHeartbeat(hq: Hq): { stop(): void } {
  const beat = (): void => {
    try { hq.store.setKv('heartbeat_at', now()); } catch (err) { log('warn', 'heartbeat failed', err); }
  };
  beat();
  const t = setInterval(beat, Math.max(1, hq.settings.alarm.heartbeat_minutes) * 60_000);
  t.unref();
  return { stop: () => clearInterval(t) };
}
