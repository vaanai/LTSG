// A tiny router: method + path patterns with :params, a size-limited JSON
// body, query parsing, and errors turned into JSON {error} with a status.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { log } from '../engine/hq.ts';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  raw: Buffer;          // the body as received (GitHub signs these exact bytes)
  body: unknown;        // parsed JSON, or undefined when there was no body
  ip: string;
  caller?: string;      // who is calling, once auth has run
}

// A handler returns a value to send as JSON, or undefined when it wrote the response itself.
export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Route { method: string; parts: string[]; handler: Handler; bodyLimit?: number }

export const DEFAULT_BODY_LIMIT = 1024 * 1024;

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: { bodyLimit?: number } = {}): this {
    this.routes.push({ method, parts: split(pattern), handler, bodyLimit: opts.bodyLimit });
    return this;
  }
  get(p: string, h: Handler): this { return this.add('GET', p, h); }
  post(p: string, h: Handler, opts?: { bodyLimit?: number }): this { return this.add('POST', p, h, opts); }
  patch(p: string, h: Handler): this { return this.add('PATCH', p, h); }

  // Finds the route for a path. `null` = no path matches; `'method'` = path matches, method doesn't.
  match(method: string, path: string): { route: Route; params: Record<string, string> } | 'method' | null {
    const parts = split(path);
    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchParts(route.parts, parts);
      if (!params) continue;
      pathMatched = true;
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) return { route, params };
    }
    return pathMatched ? 'method' : null;
  }

  // Handles the request if a route matches. Returns false when nothing matched the path.
  async handle(req: IncomingMessage, res: ServerResponse, path: string, extra: Partial<Ctx> = {}): Promise<boolean> {
    const method = req.method ?? 'GET';
    const m = this.match(method, path);
    if (m === null) return false;
    try {
      if (m === 'method') throw new HttpError(405, 'method not allowed');
      const raw = await readBody(req, m.route.bodyLimit ?? DEFAULT_BODY_LIMIT);
      const ctx: Ctx = {
        req, res, method, path, params: m.params,
        query: queryOf(req), raw, body: parseJson(raw, req), ip: clientIp(req), ...extra,
      };
      const out = await m.route.handler(ctx);
      if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
    } catch (err) {
      sendError(res, err);
    }
    return true;
  }
}

function split(p: string): string[] {
  return p.split('/').filter(Boolean);
}

function matchParts(pattern: string[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    if (p.startsWith(':')) {
      try { params[p.slice(1)] = decodeURIComponent(parts[i]); } catch { return null; }
    } else if (p !== parts[i]) return null;
  }
  return params;
}

export function queryOf(req: IncomingMessage): URLSearchParams {
  const url = req.url ?? '/';
  const i = url.indexOf('?');
  return new URLSearchParams(i >= 0 ? url.slice(i + 1) : '');
}

export function pathOf(req: IncomingMessage): string {
  const url = req.url ?? '/';
  const i = url.indexOf('?');
  return i >= 0 ? url.slice(0, i) : url;
}

export function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD') return Promise.resolve(Buffer.alloc(0));
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) return Promise.reject(new HttpError(413, 'body too large'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'body too large'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', err => { if (!failed) { failed = true; reject(err); } });
  });
}

function parseJson(raw: Buffer, req: IncomingMessage): unknown {
  if (!raw.length) return undefined;
  const type = String(req.headers['content-type'] ?? '');
  // GitHub can send form-encoded payloads; anything not JSON is left to the handler via ctx.raw.
  if (type && !type.includes('json')) return undefined;
  try { return JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'body is not valid JSON'); }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : text);
}

export function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(res.req?.method === 'HEAD' ? undefined : text);
}

// Turns any thrown thing into a JSON error. Engine errors are usually the
// caller's mistake (wrong state, unknown id), so they come back as 4xx with
// their message; programming errors come back as a plain 500.
export function sendError(res: ServerResponse, err: unknown): void {
  const { status, message } = errorInfo(err);
  // Errors thrown on purpose (a 503 for a bridge that isn't set up, a 404) are answers, not bugs.
  // Only something unexpected gets a stack in the log.
  if (status >= 500 && !(err instanceof HttpError)) log('error', 'request failed', err);
  if (res.headersSent) { res.destroy(); return; }
  sendJson(res, status, { error: message });
}

export function errorInfo(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || !(err instanceof Error)) {
    return { status: 500, message: 'internal error' };
  }
  const s = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
  if (typeof s === 'number' && s >= 400 && s < 600) return { status: s, message: err.message };
  if (/not found|no such|unknown (item|decision|run|project)/i.test(err.message)) return { status: 404, message: err.message };
  return { status: 400, message: err.message };
}

// ---- input checks: never trust a body ----

type Obj = Record<string, unknown>;

export function asObject(v: unknown, what = 'body'): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, `${what} must be a JSON object`);
  return v as Obj;
}

export function str(o: Obj, key: string, opts: { max?: number; min?: number } = {}): string {
  const v = o[key];
  if (typeof v !== 'string') throw new HttpError(400, `${key} must be a string`);
  const t = v.trim();
  if (t.length < (opts.min ?? 1)) throw new HttpError(400, `${key} is empty`);
  if (t.length > (opts.max ?? 10_000)) throw new HttpError(400, `${key} is too long (max ${opts.max ?? 10_000})`);
  return t;
}

export function optStr(o: Obj, key: string, opts: { max?: number } = {}): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, `${key} must be a string`);
  if (v.length > (opts.max ?? 10_000)) throw new HttpError(400, `${key} is too long (max ${opts.max ?? 10_000})`);
  return v;
}

export function int(o: Obj, key: string, opts: { min?: number; max?: number } = {}): number {
  const v = o[key];
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new HttpError(400, `${key} must be a whole number`);
  if (opts.min !== undefined && n < opts.min) throw new HttpError(400, `${key} must be at least ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new HttpError(400, `${key} must be at most ${opts.max}`);
  return n;
}

export function optInt(o: Obj, key: string, opts: { min?: number; max?: number } = {}): number | undefined {
  return o[key] === undefined || o[key] === null ? undefined : int(o, key, opts);
}

export function optBool(o: Obj, key: string): boolean | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `${key} must be true or false`);
  return v;
}

export function oneOf<T extends string>(o: Obj, key: string, allowed: readonly T[]): T {
  const v = o[key];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new HttpError(400, `${key} must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

// Query values come in as strings.
export function queryInt(q: URLSearchParams, key: string, def: number, min: number, max: number): number {
  const raw = q.get(key);
  if (raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new HttpError(400, `${key} must be a whole number`);
  return Math.min(max, Math.max(min, n));
}

export function idParam(ctx: Ctx, key = 'id'): number {
  const n = Number(ctx.params[key]);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, `${key} must be a positive whole number`);
  return n;
}
