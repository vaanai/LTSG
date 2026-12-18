// Usage and rate limits. When a vendor says "you've hit your limit", the run
// didn't fail on its merits: the work waits for the limit to reset, on the same
// teammate and model. Nothing here ever picks a weaker model.
//
// The CLI's wording changes between versions, so this reads defensively: an
// epoch after a pipe ("usage limit reached|1760000000"), "resets 3pm
// (America/Los_Angeles)", an ISO time, "try again in 20 minutes", or nothing
// at all (then a default wait).

export interface LimitHit {
  message: string;     // the vendor's words, one line
  resets_at: string;   // ISO time the hold ends
  parsed: boolean;     // false when the reset time is the box's default guess
}

// Words that only show up when a limit really was hit, even in a run that
// otherwise looks finished.
const STRONG = /\b(usage limit|limit reached|reached (your|the) (usage |daily |weekly )?limit|hit (your|the) (usage |daily |weekly )?limit|(5|five)[- ]hour limit|weekly limit|session limit|out of (extra )?usage|credit balance is too low)\b/i;
// Words that mean a limit only when the run already ended with an error.
const WEAK = /\b(429|529|rate[_ -]?limit(ed)?|too many requests|overloaded(_error)?|quota)\b/i;
const OVERLOADED_ONLY = /\b(529|overloaded(_error)?)\b/i;

export const DEFAULT_LIMIT_HOLD_MS = 60 * 60_000;
export const OVERLOADED_HOLD_MS = 15 * 60_000;
const MAX_HOLD_MS = 8 * 24 * 3600_000;

// `errored`: the run already ended badly, so weaker signals count too. A run
// that finished normally only counts when its whole reply is a short limit notice.
export function detectLimit(text: string | null | undefined, opts: { errored: boolean; timezone?: string; now?: number; resetsAt?: number | null }): LimitHit | null {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const now = opts.now ?? Date.now();
  const strong = STRONG.test(t);
  if (!strong) {
    if (!opts.errored || !WEAK.test(t)) return null;
  } else if (!opts.errored && (t.length > 400 || t.includes('```'))) {
    return null; // a real answer that happens to talk about limits
  }
  const message = oneLine(t.replace(/\|\d{10,13}\b/, ''), 300);
  const given = opts.resetsAt && opts.resetsAt > now ? opts.resetsAt : null;
  const parsed = given ?? parseReset(t, opts.timezone ?? 'UTC', now);
  if (parsed && parsed > now && parsed - now <= MAX_HOLD_MS) {
    return { message, resets_at: new Date(parsed).toISOString(), parsed: true };
  }
  const wait = !strong && OVERLOADED_ONLY.test(t) ? OVERLOADED_HOLD_MS : DEFAULT_LIMIT_HOLD_MS;
  return { message, resets_at: new Date(now + wait).toISOString(), parsed: false };
}

// Finds when a limit resets, as epoch ms, or null.
export function parseReset(text: string, timezone: string, now = Date.now()): number | null {
  // "Claude AI usage limit reached|1760000000" (seconds or milliseconds)
  const epoch = /\|(\d{10,13})\b/.exec(text) ?? /\b(?:resets?_?at|reset_time|resetsAt)["':=\s]+(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    return epoch[1].length >= 13 ? n : n * 1000;
  }
  // An ISO time
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(text);
  if (iso) {
    const n = Date.parse(iso[1]);
    if (!Number.isNaN(n)) return n;
  }
  // "try again in 20 minutes", "retry after 30 seconds", "resets in 2h 15m"
  const rel = /\b(?:try again|retry|resets?|available again)\s+(?:in|after)\s+((?:\d+\s*(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\s*)+)/i.exec(text);
  if (rel) {
    let ms = 0;
    for (const m of rel[1].matchAll(/(\d+)\s*([a-z]+)/gi)) {
      const n = Number(m[1]);
      const u = m[2].toLowerCase();
      ms += u.startsWith('d') ? n * 86_400_000 : u.startsWith('h') ? n * 3_600_000 : u.startsWith('m') ? n * 60_000 : n * 1000;
    }
    if (ms > 0) return now + ms;
  }
  // "resets 3pm", "resets at 3:30 PM (America/Los_Angeles)", "resets 15:00"
  const clock = /\bresets?\s+(?:at\s+)?(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)+|UTC)\))?/i.exec(text);
  if (clock) {
    let hour = Number(clock[2]);
    const minute = Number(clock[3] ?? 0);
    const ampm = clock[4]?.toLowerCase();
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    if (hour > 23 || minute > 59 || (!ampm && !clock[3] && hour > 23)) return null;
    const tz = clock[5] && validZone(clock[5]) ? clock[5] : timezone;
    const day = clock[1] ? ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(clock[1].toLowerCase()) : null;
    return nextClockTime(hour, minute, tz, now, day);
  }
  return null;
}

function validZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// The next time the clock in `tz` reads hour:minute (on `weekday` if given), after now.
export function nextClockTime(hour: number, minute: number, tz: string, now = Date.now(), weekday: number | null = null): number {
  const zone = validZone(tz) ? tz : 'UTC';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUtc - Math.floor(now / 1000) * 1000; // local minus real
  let at = Date.UTC(+parts.year, +parts.month - 1, +parts.day, hour, minute) - offset;
  const today = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(String(parts.weekday));
  if (weekday !== null && weekday >= 0 && today >= 0) at += ((weekday - today + 7) % 7) * 86_400_000;
  while (at <= now) at += weekday !== null ? 7 * 86_400_000 : 86_400_000;
  return at;
}

// "3:00 PM", or "Fri 3:00 PM" when it isn't today, in the owner's time zone.
export function clockWords(iso: string, tz: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const zone = validZone(tz) ? tz : 'UTC';
  const time = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(d);
  const day = (x: Date): string => new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(x);
  if (day(d) === day(new Date(now))) return time;
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' }).format(d);
  return d.getTime() - now < 6 * 86_400_000 ? `${wd} ${time}` : `${new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric' }).format(d)} ${time}`;
}

export function limitError(hit: LimitHit): string {
  return `limit: ${hit.message} (resets ${hit.resets_at}${hit.parsed ? '' : ', estimated'})`;
}

export const isLimitError = (error: string | null | undefined): boolean => typeof error === 'string' && error.startsWith('limit:');

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// ---- not signed in ----
// A run that failed because the tool isn't signed in on the box didn't fail on
// its merits either. Its work waits (same teammate, same model) until someone
// signs in; the box checks again now and then. Only read when the run already
// ended with an error, so an answer that talks about logins never counts.
const LOGIN = /(not (signed|logged) in|please (run )?\/login|run \/login|invalid api[ _-]?key|invalid x-api-key|invalid bearer token|authentication[_ ](error|failed|required)|oauth token (has )?(expired|been revoked|is invalid)|api error:? ?401\b|\b401\b.{0,40}(unauthori[sz]ed|authenticat|api key|token)|unauthori[sz]ed.{0,40}\b401\b)/i;

export function detectLogin(text: string | null | undefined, opts: { errored: boolean; short?: boolean }): string | null {
  if (!opts.errored) return null;
  const t = String(text ?? '').trim();
  if (!t) return null;
  // Long prose or code is a teammate talking about logins, not the tool refusing to start.
  if (opts.short && (t.length > 600 || t.includes('```'))) return null;
  // One plugged-in server (MCP) refusing a token is that server's problem, not the tool's own sign-in.
  const hit = t.split('\n').find(l => LOGIN.test(l) && !/\bmcp\b/i.test(l));
  return hit ? oneLine(hit, 300) : null;
}

export const loginError = (message: string): string => `login: ${message}`;
export const isLoginError = (error: string | null | undefined): boolean => typeof error === 'string' && error.startsWith('login:');
// A hold (limit or login) is never the teammate's failure.
export const isHoldError = (error: string | null | undefined): boolean => isLimitError(error) || isLoginError(error);
