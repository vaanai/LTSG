// Who may call what. The owner logs in with HQ_OWNER_TOKEN and gets a signed
// cookie; Grok Bot and the team tools use bearer tokens. All compares are
// constant-time. With no owner token set the box is in dev mode and only
// answers requests made on this machine.
import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { Hq } from '../engine/hq.ts';
import { HttpError, clientIp } from './router.ts';

export const COOKIE = 'hq_session';
const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 3600_000;

// Hashing both sides first makes the compare constant-time even when lengths differ.
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function isLoopback(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.startsWith('127.');
}

export function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---- owner session cookie ----

// The signing key comes from the owner token, so changing the token logs every device out.
function sessionKey(ownerToken: string): Buffer {
  return createHmac('sha256', 'hq-session-key-v1').update(ownerToken).digest();
}

export function makeSession(ownerToken: string, nowMs = Date.now()): string {
  const payload = `${nowMs.toString(36)}.${randomBytes(9).toString('base64url')}`;
  const sig = createHmac('sha256', sessionKey(ownerToken)).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function checkSession(ownerToken: string, value: string, nowMs = Date.now()): boolean {
  const parts = value.split('.');
  if (parts.length !== 3) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const want = createHmac('sha256', sessionKey(ownerToken)).update(payload).digest('base64url');
  if (!safeEqual(parts[2], want)) return false;
  const issued = parseInt(parts[0], 36);
  return Number.isFinite(issued) && issued <= nowMs + 60_000 && nowMs - issued < SESSION_MS;
}

function overHttps(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket).encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

export function setSessionCookie(req: IncomingMessage, res: ServerResponse, ownerToken: string): void {
  const parts = [
    `${COOKIE}=${makeSession(ownerToken)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${SESSION_DAYS * 86400}`,
  ];
  if (overHttps(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: IncomingMessage, res: ServerResponse): void {
  const parts = [`${COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (overHttps(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

// Dev mode trusts this machine only. A request that came through a proxy
// (even one on this machine) may be from anywhere, so it doesn't count.
function devLocal(req: IncomingMessage): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded'] || req.headers['x-real-ip']) return false;
  return isLoopback(clientIp(req));
}

// Throws 401/403 unless the request is the owner. Returns how he proved it.
export function requireOwner(hq: Hq, req: IncomingMessage): 'cookie' | 'bearer' | 'dev' {
  const token = hq.secrets.ownerToken;
  if (!token) {
    if (devLocal(req)) return 'dev';
    throw new HttpError(403, 'dev mode: only requests from this machine are allowed (set HQ_OWNER_TOKEN)');
  }
  const b = bearer(req);
  if (b && safeEqual(b, token)) return 'bearer';
  const c = cookies(req)[COOKIE];
  if (c && checkSession(token, c)) {
    checkOrigin(req);
    return 'cookie';
  }
  throw new HttpError(401, 'login needed');
}

// SameSite=Strict already blocks cross-site cookies; this is a second lock
// on changes: a browser that says where the request came from must say "here".
function checkOrigin(req: IncomingMessage): void {
  const m = req.method ?? 'GET';
  if (m === 'GET' || m === 'HEAD') return;
  const origin = req.headers.origin;
  if (!origin) return;
  let host: string; // "null" (sandboxed or file pages) fails to parse and is refused
  try { host = new URL(origin).host; } catch { throw new HttpError(403, 'cross-site request refused'); }
  const fwdHost = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
  if (host !== req.headers.host && host !== fwdHost) throw new HttpError(403, 'cross-site request refused');
}

export function checkOwnerToken(hq: Hq, given: string): boolean {
  const token = hq.secrets.ownerToken;
  return !!token && safeEqual(given, token);
}

// ---- Grok Bot ----

export function requireBot(hq: Hq, req: IncomingMessage): void {
  const token = hq.secrets.grokbotToken;
  if (!token) throw new HttpError(503, "Grok Bot isn't set up on this box (GROKBOT_TOKEN is not set)");
  const b = bearer(req);
  if (!b || !safeEqual(b, token)) throw new HttpError(401, 'bad token');
}

// ---- team tools (MCP) ----

// Returns the caller name: the HQ_MCP_TOKEN_<NAME> it matched, or the teammate
// a per-run token belongs to.
export function mcpCaller(hq: Hq, req: IncomingMessage, runTokenLookup?: (t: string) => string | null): string {
  const b = bearer(req);
  if (!b) throw new HttpError(401, 'bearer token needed');
  let found: string | null = null;
  // Check every token so timing doesn't reveal which names exist.
  for (const [name, tok] of Object.entries(hq.secrets.mcpTokens)) {
    if (safeEqual(b, tok) && !found) found = name;
  }
  if (found) return found;
  const fromRun = runTokenLookup?.(b) ?? null;
  if (fromRun) return fromRun;
  throw new HttpError(401, 'bad token');
}

// ---- login rate limit ----

export class RateLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  private limit: number;
  private windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  // Returns seconds to wait, or 0 when allowed.
  take(key: string, now = Date.now()): number {
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    const h = this.hits.get(key);
    if (!h || h.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      return 0;
    }
    h.count++;
    return h.count > this.limit ? Math.ceil((h.reset - now) / 1000) : 0;
  }
}

// ---- failed tokens on the doors that may face the internet ----

// /mcp, /api/bot/* and /hooks/github can be exposed through Tailscale Funnel or
// a tunnel. Each bad token (a 401) from an address counts; after `limit` of
// them in one window that address gets 429 until the window ends. Callers with
// a good token never count, so real use is never slowed. The tokens are long
// and random, so this is about noise and wasted work more than guessing.
export class AuthFailLimiter {
  private fails = new Map<string, { count: number; reset: number }>();
  readonly limit: number;
  readonly windowMs: number;
  constructor(limit = 20, windowMs = 10 * 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  // Seconds this address must wait, or 0 when it may try.
  blocked(key: string, now = Date.now()): number {
    const f = this.fails.get(key);
    if (!f) return 0;
    if (f.reset <= now) { this.fails.delete(key); return 0; }
    return f.count >= this.limit ? Math.max(1, Math.ceil((f.reset - now) / 1000)) : 0;
  }
  fail(key: string, now = Date.now()): void {
    if (this.fails.size > 10_000) for (const [k, v] of this.fails) if (v.reset <= now) this.fails.delete(k);
    const f = this.fails.get(key);
    if (!f || f.reset <= now) this.fails.set(key, { count: 1, reset: now + this.windowMs });
    else f.count++;
  }
}

// The address to count failures against, or null for a call made directly on
// this machine (the box's own teammates; never exposed, so never held back).
// Behind a proxy on this machine (Tailscale serve/funnel, cloudflared) every
// request comes from loopback, so the last X-Forwarded-For entry (the one that
// proxy added) stands for the caller.
export function callerAddress(req: IncomingMessage): string | null {
  const ip = clientIp(req);
  if (!isLoopback(ip)) return ip;
  const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',').map(x => x.trim()).filter(Boolean);
  if (fwd.length) return `fwd:${fwd[fwd.length - 1]}`;
  return req.headers['forwarded'] || req.headers['x-real-ip'] ? 'fwd:unknown' : null;
}
