// Little helpers the engine modules share.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.ts';
import type { Settings, TeammateConfig } from '../config.ts';
import type { Risk } from '../types.ts';

// An error the API layer turns into the right status code.
export class EngineError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// One step up the effort ladder; never down.
export function strongerEffort(e: string | null | undefined): string {
  const i = EFFORTS.indexOf(String(e ?? 'high'));
  if (i < 0) return String(e ?? 'high');
  return EFFORTS[Math.min(i + 1, EFFORTS.length - 1)];
}

export function atLeast(e: string | null | undefined, floor: string): string {
  const i = EFFORTS.indexOf(String(e ?? ''));
  const f = EFFORTS.indexOf(floor);
  if (i < 0) return e ? String(e) : floor;
  return EFFORTS[Math.max(i, f)];
}

export const RISKY: Risk[] = ['money', 'public', 'secrets', 'irreversible'];
export const isRisky = (risks: Risk[] | null | undefined): boolean => !!risks?.some(r => RISKY.includes(r));
// The card's risk: the strongest tag, or reversible.
export function cardRisk(risks: Risk[] | null | undefined): Risk {
  for (const r of ['irreversible', 'money', 'secrets', 'public'] as Risk[]) if (risks?.includes(r)) return r;
  return 'reversible';
}

export function line(s: string | null | undefined, max = 140): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function tail(s: string | null | undefined, max: number): string {
  const t = String(s ?? '');
  return t.length > max ? '…' + t.slice(-max) : t;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Midnight today in the owner's time zone, as an ISO string.
export function startOfDay(tz: string, now = new Date()): string {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map(p => [p.type, p.value]));
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000;
    return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset).toISOString();
  } catch {
    const d = new Date(now); d.setHours(0, 0, 0, 0); return d.toISOString();
  }
}

// The owner's wall clock: the day ("2026-12-18"), the time ("03:30") and the weekday ("monday").
export function localClock(tz: string, now = new Date()): { day: string; hm: string; weekday: string } {
  let parts: Record<string, string>;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long', hourCycle: 'h23',
    }).formatToParts(now).map(p => [p.type, p.value]));
  } catch {
    return localClock('UTC', now);
  }
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}`, weekday: parts.weekday.toLowerCase() };
}

// "3:30", "03:30" and "3:30:00" all read as "03:30"; anything else is null.
export function clockTime(s: string | null | undefined): string | null {
  const m = String(s ?? '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

export const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString();

// Prompts live in prompts/*.md and are read fresh every time, so the team can improve them.
const FALLBACK: Record<string, string> = {
  company: 'You are a teammate in a small AI company run by its owner, Vaan. Read the repo yourself, think critically, decide, own the result. End with a ```handoff JSON block: did, evidence, not_done, unsure, next, review_wanted, follow_ups, lesson.',
  planner: 'Turn the ask into a plan. End with a ```plan JSON block: kind, summary, answer (questions), pieces [{title, teammate, model, effort, brief, done_when, risks}].',
  reviewer: 'Review the diff with fresh eyes; never change files. End with a ```verdict JSON block: verdict (looks_good|concerns), summary, concerns.',
  retry: 'The checks failed. The output is below. Fix forward in this session, run the check, commit, and end with a fresh handoff block.',
};
export function loadPrompt(name: string, dir = join(ROOT, 'prompts')): string {
  const p = join(dir, `${name}.md`);
  try { if (existsSync(p)) return readFileSync(p, 'utf8').trim(); } catch { /* fall through */ }
  return FALLBACK[name] ?? '';
}

// Teammates the box can start itself (not pull teammates).
export const startable = (t: TeammateConfig): boolean => t.enabled && t.adapter !== 'pull';

export function teammate(settings: Settings, id: string | null | undefined): TeammateConfig | undefined {
  return id ? settings.teammates.find(t => t.id === id) : undefined;
}

// The first enabled teammate that can build. The practice teammate only when nothing real is on.
export function firstBuilder(settings: Settings): TeammateConfig | undefined {
  const live = settings.teammates.filter(startable);
  return live.find(t => t.adapter !== 'mock') ?? live[0];
}

// Someone from the other vendor, for a fresh angle after repeated failures.
export function otherVendor(settings: Settings, current: TeammateConfig | undefined): TeammateConfig | undefined {
  if (!current) return undefined;
  return settings.teammates.find(t => startable(t) && t.adapter !== 'mock' && t.vendor !== current.vendor && t.id !== current.id);
}

export function parseJsonBlock(text: string | null | undefined, tag: string, mustHave: string): Record<string, unknown> | null {
  if (!text) return null;
  // The last tagged block wins, then any fenced JSON with the key, then a bare object.
  const tagged = new RegExp('```' + tag + '\\s*([\\s\\S]*?)```', 'g');
  const tries: string[] = [...text.matchAll(tagged)].map(m => m[1]).reverse();
  for (const m of [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].reverse()) if (m[1].includes(`"${mustHave}"`)) tries.push(m[1]);
  // A bare object as a last resort: from the first "{" before the key to the last "}".
  const k = text.indexOf(`"${mustHave}"`);
  if (k >= 0) {
    const start = text.lastIndexOf('{', k);
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) tries.push(text.slice(start, end + 1));
  }
  for (const t of tries) {
    try {
      const v = JSON.parse(t.trim());
      if (v && typeof v === 'object' && !Array.isArray(v) && mustHave in v) return v as Record<string, unknown>;
    } catch { /* try the next */ }
  }
  return null;
}
