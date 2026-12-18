// Small formatting helpers: relative times, durations, money, plain labels.
import type { ItemState, Risk } from '../api/types';

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return dur(Math.max(0, (now - t) / 1000));
}

export function until(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return dur(Math.max(0, (t - now) / 1000));
}

// 42 → "42s", 300 → "5m", 4000 → "1h06", 200000 → "2d"
export function dur(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

export function between(a: string | null | undefined, b: string | null | undefined): string {
  if (!a) return '';
  const end = b ? Date.parse(b) : Date.now();
  return dur((end - Date.parse(a)) / 1000);
}

export function money(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `$${n.toFixed(n >= 100 ? 0 : digits)}`;
}

export function clock(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

export const STATE_LABEL: Record<ItemState, string> = {
  new: 'new',
  planning: 'planning',
  waiting_owner: 'needs you',
  queued: 'queued',
  running: 'running',
  checking: 'checking',
  review: 'in review',
  done: 'done',
  failed: 'failed',
  unverified: 'unverified',
  stuck: 'stuck',
  cancelled: 'cancelled',
  undone: 'undone',
};

// Colour family per state (CSS class suffix).
export function stateTone(s: ItemState): 'accent' | 'blue' | 'violet' | 'green' | 'amber' | 'red' | 'grey' {
  switch (s) {
    case 'waiting_owner': return 'accent';
    case 'running': case 'planning': return 'blue';
    case 'checking': case 'review': return 'violet';
    case 'done': return 'green';
    case 'stuck': case 'unverified': return 'amber';
    case 'failed': return 'red';
    default: return 'grey';
  }
}

export const RISK_LABEL: Record<Risk, string> = {
  reversible: 'reversible',
  public: 'public',
  money: 'money',
  irreversible: 'irreversible',
  secrets: 'secrets',
};

export const RISK_HINT: Record<Risk, string> = {
  reversible: 'Can be undone. May go ahead with its default on a timer.',
  public: 'Others will see it. Never acts on its own.',
  money: 'Spends money. Never acts on its own.',
  irreversible: "Can't be undone. Never acts on its own.",
  secrets: 'Touches secrets. Never acts on its own.',
};

export function isRisky(r: Risk): boolean {
  return r !== 'reversible';
}

export function pct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `${Math.round(n * 100)}%`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// A Claude (or other vendor) usage-limit hold. The box fails the run with an
// error starting "limit:" and the item waits ("Claude limit (resets 3:40 PM)").
// It's a wait, not a failure: nothing is wrong and it picks up by itself.
export function isLimitError(err: string | null | undefined): boolean {
  return !!err && /^\s*limit:/i.test(err);
}

export function limitText(err: string | null | undefined): string {
  return (err ?? '').replace(/^\s*limit:\s*/i, '').trim();
}

export function isLimitWait(waitingOn: string | null | undefined): boolean {
  return !!waitingOn && /\blimit\b/i.test(waitingOn);
}

// The tool isn't signed in on the box: the run failed with an error starting
// "login:" and the item waits ("Claude needs signing in on the box"). Not the
// teammate's failure; it picks up once someone signs in (or on Resume / Retry).
export function isLoginError(err: string | null | undefined): boolean {
  return !!err && /^\s*login:/i.test(err);
}

export function loginText(err: string | null | undefined): string {
  return (err ?? '').replace(/^\s*login:\s*/i, '').trim();
}

export function isLoginWait(waitingOn: string | null | undefined): boolean {
  return !!waitingOn && /needs signing in/i.test(waitingOn);
}
