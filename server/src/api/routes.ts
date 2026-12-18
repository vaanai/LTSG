// Every owner route in docs/API.md. The engine owns item states; this layer
// checks inputs, calls the engine or the store, and shapes the reply.
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Hq } from '../engine/hq.ts';
import { ownerPresent } from '../engine/hq.ts';
import type { EngineApi, ItemSummary, ItemAction, ControlAction, Board } from '../engine/contract.ts';
import type { Item, Project } from '../types.ts';
import {
  Router, HttpError, asObject, str, optStr, optInt, optBool, oneOf, queryInt, idParam, sendText,
} from './router.ts';
import { checkOwnerToken, setSessionCookie, clearSessionCookie, RateLimiter, callerAddress } from './auth.ts';
import { streamHandler } from './sse.ts';

export const ITEM_ACTIONS: readonly ItemAction[] = ['merge', 'merge_anyway', 'changes', 'undo', 'retry', 'cancel', 'reply', 'raise', 'lower', 'stop'];
export const CONTROL_ACTIONS: readonly ControlAction[] = ['pause', 'resume', 'quiet', 'normal', 'restart', 'backup', 'weekly_look'];
const ITEM_STATES = ['new', 'planning', 'waiting_owner', 'queued', 'running', 'checking', 'review', 'done', 'failed', 'unverified', 'stuck', 'cancelled', 'undone'];
const AWAY_GAP_MS = 30 * 60_000;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;

// The only route reachable without auth (besides /health). Kept separate so
// main.ts can put it in front of the owner check.
export function loginRouter(hq: Hq): Router {
  const limiter = new RateLimiter(10, 60_000);
  const r = new Router();
  r.post('/api/login', ctx => {
    const wait = limiter.take(callerAddress(ctx.req) ?? ctx.ip);
    if (wait) {
      ctx.res.setHeader('Retry-After', String(wait));
      throw new HttpError(429, 'too many tries, wait a minute');
    }
    const b = asObject(ctx.body);
    if (!hq.secrets.ownerToken) return { ok: true, dev: true }; // dev mode: nothing to check, loopback only
    const token = str(b, 'token', { max: 1024 });
    if (!checkOwnerToken(hq, token)) throw new HttpError(401, 'wrong token');
    setSessionCookie(ctx.req, ctx.res, hq.secrets.ownerToken);
    return { ok: true };
  }, { bodyLimit: 8 * 1024 });
  return r;
}

export function ownerRouter(hq: Hq, engine: EngineApi): Router {
  const { store, settings } = hq;
  const r = new Router();

  r.post('/api/logout', ctx => { clearSessionCookie(ctx.req, ctx.res); return { ok: true }; });

  r.get('/api/me', () => ({ owner_name: settings.owner_name, timezone: settings.timezone, present: ownerPresent(hq) }));

  r.post('/api/presence', () => {
    recordPresence(hq);
    return { ok: true };
  });

  r.get('/api/board', () => engine.board());

  r.post('/api/ask', ctx => {
    const b = asObject(ctx.body);
    const text = str(b, 'text', { max: 20_000 });
    const project_id = optProject(hq, b.project_id);
    return { item: engine.ask(text, { source: 'owner', actor: 'owner', project_id }) };
  });

  r.post('/api/launch', ctx => {
    const b = asObject(ctx.body);
    const project_id = str(b, 'project_id', { max: 64 });
    if (!store.getProject(project_id)) throw new HttpError(404, `no project "${project_id}"`);
    const teammate = str(b, 'teammate', { max: 64 });
    if (!settings.teammates.some(t => t.id === teammate)) throw new HttpError(400, `no teammate "${teammate}"`);
    const kind = b.kind === undefined ? undefined : oneOf(b, 'kind', ['change', 'research'] as const);
    return {
      item: engine.launch({
        project_id, teammate, kind,
        model: optStr(b, 'model', { max: 100 }),
        effort: optStr(b, 'effort', { max: 20 }),
        title: optStr(b, 'title', { max: 300 }),
        body: optStr(b, 'body', { max: 50_000 }) ?? '',
        attempts: optInt(b, 'attempts', { min: 1, max: 4 }),
        review: optBool(b, 'review'),
      }),
    };
  });

  r.get('/api/items', ctx => {
    const project_id = ctx.query.get('project_id') || undefined;
    const state = ctx.query.get('state') || undefined;
    const states = state ? state.split(',').filter(s => ITEM_STATES.includes(s)) : undefined;
    if (state && !states?.length) throw new HttpError(400, 'unknown state');
    const limit = queryInt(ctx.query, 'limit', 100, 1, 500);
    return { items: engine.items({ project_id, states, limit }) };
  });

  r.get('/api/items/:id', ctx => engine.itemDetail(idParam(ctx)));

  r.get('/api/items/:id/diff', ctx => {
    const id = idParam(ctx);
    if (!store.getItem(id)) throw new HttpError(404, 'item not found');
    return { patch: engine.diff(id) };
  });

  r.post('/api/items/:id/action', ctx => {
    const id = idParam(ctx);
    const b = asObject(ctx.body);
    const action = oneOf(b, 'action', ITEM_ACTIONS);
    const note = optStr(b, 'note', { max: 20_000 }) ?? null;
    if (!store.getItem(id)) throw new HttpError(404, 'item not found');
    return { item: engine.itemAction(id, action, note) };
  });

  r.get('/api/decisions', ctx => {
    const status = ctx.query.get('status') || undefined;
    if (status && !['open', 'answered', 'expired', 'withdrawn'].includes(status)) throw new HttpError(400, 'unknown status');
    const item = ctx.query.get('item_id');
    const item_id = item ? Number(item) : undefined;
    if (item_id !== undefined && !Number.isInteger(item_id)) throw new HttpError(400, 'item_id must be a whole number');
    return { decisions: store.listDecisions({ status, item_id, limit: queryInt(ctx.query, 'limit', 100, 1, 500) }) };
  });

  r.post('/api/decisions/batch', ctx => {
    const b = asObject(ctx.body);
    if (!Array.isArray(b.ids) || b.ids.length === 0 || b.ids.length > 200) throw new HttpError(400, 'ids must be a list of 1-200 decision ids');
    const confirmRisky = optBool(b, 'confirm_risky') ?? false;
    const answered: number[] = [];
    const skipped: { id: number; reason: string }[] = [];
    for (const raw of b.ids) {
      const id = Number(raw);
      const d = Number.isInteger(id) ? store.getDecision(id) : null;
      if (!d) { skipped.push({ id, reason: 'not found' }); continue; }
      if (d.status !== 'open') { skipped.push({ id, reason: `already ${d.status}` }); continue; }
      if (!d.default_key) { skipped.push({ id, reason: 'no default answer' }); continue; }
      if (d.risk !== 'reversible' && !confirmRisky) { skipped.push({ id, reason: `${d.risk}: answer it on its own` }); continue; }
      try {
        engine.answer(id, d.default_key, null, 'desk');
        answered.push(id);
      } catch (err) {
        skipped.push({ id, reason: err instanceof Error ? err.message : 'failed' });
      }
    }
    return { answered, skipped };
  });

  r.post('/api/decisions/:id/answer', ctx => {
    const id = idParam(ctx);
    const b = asObject(ctx.body);
    const key = str(b, 'key', { max: 100 });
    const note = optStr(b, 'note', { max: 20_000 }) ?? null;
    const d = store.getDecision(id);
    if (!d) throw new HttpError(404, 'decision not found');
    if (d.status !== 'open') throw new HttpError(409, `this card is already ${d.status}`);
    if (!d.options.some(o => o.key === key)) throw new HttpError(400, `unknown choice "${key}"`);
    return { decision: engine.answer(id, key, note, 'desk') };
  });

  r.get('/api/projects', () => ({ projects: store.listProjects() }));

  r.post('/api/projects', ctx => {
    const b = asObject(ctx.body);
    const id = str(b, 'id', { max: 40 });
    if (!SLUG.test(id)) throw new HttpError(400, 'id must be a short slug: lowercase letters, digits, - or _');
    if (store.getProject(id)) throw new HttpError(409, `project "${id}" already exists`);
    const fields = projectFields(b);
    if (!fields.name) throw new HttpError(400, 'name is empty');
    const project = store.upsertProject({ ...fields, id, name: fields.name });
    hq.bus.emit({ type: 'project.created', summary: `New project: ${project.name}`, actor: 'owner', project_id: id });
    return { project };
  });

  r.patch('/api/projects/:id', ctx => {
    const existing = store.getProject(ctx.params.id);
    if (!existing) throw new HttpError(404, 'project not found');
    const fields = projectFields(asObject(ctx.body));
    const project = store.upsertProject({ ...fields, id: existing.id, name: fields.name ?? existing.name });
    hq.bus.emit({ type: 'project.updated', summary: `Project ${project.name} updated`, actor: 'owner', project_id: existing.id, data: { fields: Object.keys(fields) } });
    return { project };
  });

  r.get('/api/team', () => engine.team());

  r.get('/api/runs', ctx => {
    const teammate = ctx.query.get('teammate') || undefined;
    const item = ctx.query.get('item_id');
    const item_id = item ? Number(item) : undefined;
    if (item_id !== undefined && !Number.isInteger(item_id)) throw new HttpError(400, 'item_id must be a whole number');
    return { runs: store.listRuns({ teammate, item_id, limit: queryInt(ctx.query, 'limit', 50, 1, 500) }) };
  });

  r.get('/api/runs/:id', ctx => {
    const run = store.getRun(idParam(ctx));
    if (!run) throw new HttpError(404, 'run not found');
    return { run };
  });

  r.get('/api/runs/:id/log', ctx => {
    const run = store.getRun(idParam(ctx));
    if (!run) throw new HttpError(404, 'run not found');
    const lines = queryInt(ctx.query, 'tail', 400, 1, 20_000);
    sendText(ctx.res, 200, run.log_path ? readTail(hq.settings.data_dir, run.log_path, lines) : '');
  });

  r.get('/api/since', ctx => engine.since(sinceTs(hq, ctx.query.get('ts'))));

  r.post('/api/control', ctx => {
    const action = oneOf(asObject(ctx.body), 'action', CONTROL_ACTIONS);
    return engine.control(action, 'desk');
  });

  r.get('/api/events', ctx => {
    const after = ctx.query.get('after_id');
    const item = ctx.query.get('item_id');
    const after_id = after ? Number(after) : undefined;
    const item_id = item ? Number(item) : undefined;
    if ((after_id !== undefined && !Number.isInteger(after_id)) || (item_id !== undefined && !Number.isInteger(item_id))) {
      throw new HttpError(400, 'after_id and item_id must be whole numbers');
    }
    return { events: store.listEvents({ after_id, item_id, limit: queryInt(ctx.query, 'limit', 100, 1, 1000) }) };
  });

  r.get('/api/stream', ctx => streamHandler(hq, ctx));

  r.get('/api/settings', () => ({ settings, secrets_set: secretsSet(hq) }));

  // hq.db backups on disk, newest first. POST /api/control {action: "backup"} takes one now.
  r.get('/api/backups', () => {
    if (!engine.backups) throw new HttpError(404, 'backups are not available');
    return engine.backups();
  });

  return r;
}

// ---- helpers shared with the bot routes ----

// The desk pings while open. When he comes back after a real break, the
// previous "seen" time becomes his last visit, so /since means "since you left".
export function recordPresence(hq: Hq, nowMs = Date.now()): void {
  const prev = hq.store.getKv('owner_seen_at');
  if (prev && nowMs - Date.parse(prev) > AWAY_GAP_MS) hq.store.setKv('owner_last_visit_at', prev);
  hq.store.setKv('owner_seen_at', new Date(nowMs).toISOString());
}

export function sinceTs(hq: Hq, given: string | null): string {
  if (given) {
    const t = Date.parse(given);
    if (Number.isNaN(t)) throw new HttpError(400, 'ts must be an ISO date');
    return new Date(t).toISOString();
  }
  return hq.store.getKv('owner_last_visit_at') ?? new Date(Date.now() - 24 * 3600_000).toISOString();
}

export function optProject(hq: Hq, v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 64) throw new HttpError(400, 'project_id must be a string');
  if (!hq.store.getProject(v)) throw new HttpError(404, `no project "${v}"`);
  return v;
}

function secretsSet(hq: Hq): Record<string, boolean> {
  const s = hq.secrets;
  const out: Record<string, boolean> = {
    HQ_OWNER_TOKEN: !!s.ownerToken,
    GROKBOT_WEBHOOK_URL: !!s.grokbotWebhookUrl,
    GROKBOT_TOKEN: !!s.grokbotToken,
    GROK_API_KEY: !!s.grokApiKey,
    TELEGRAM_BOT_TOKEN: !!s.telegramBotToken,
    TELEGRAM_CHAT_ID: !!s.telegramChatId,
    GITHUB_TOKEN: !!s.githubToken,
    GITHUB_WEBHOOK_SECRET: !!s.githubWebhookSecret,
  };
  for (const name of Object.keys(s.mcpTokens)) out[`HQ_MCP_TOKEN_${name.toUpperCase()}`] = true;
  return out;
}

function projectFields(b: Record<string, unknown>): Partial<Project> {
  const p: Partial<Project> = {};
  if (b.name !== undefined) p.name = str(b, 'name', { max: 100 });
  for (const k of ['repo_path', 'remote'] as const) {
    if (b[k] === null) p[k] = null;
    else if (b[k] !== undefined) p[k] = str(b, k, { max: 1000 });
  }
  if (b.default_branch !== undefined) {
    p.default_branch = str(b, 'default_branch', { max: 200 });
    if (!/^[\w./-]+$/.test(p.default_branch) || p.default_branch.includes('..')) throw new HttpError(400, 'default_branch is not a valid branch name');
  }
  if (b.checks !== undefined) {
    if (!Array.isArray(b.checks) || b.checks.length > 30 || b.checks.some(c => typeof c !== 'string' || !c.trim() || c.length > 2000)) {
      throw new HttpError(400, 'checks must be a list of shell commands');
    }
    p.checks = (b.checks as string[]).map(c => c.trim());
  }
  if (b.merge !== undefined) p.merge = oneOf(b, 'merge', ['auto', 'owner'] as const);
  if (b.brief !== undefined) p.brief = optStr(b, 'brief', { max: 50_000 }) ?? '';
  if (b.notes !== undefined) p.notes = optStr(b, 'notes', { max: 50_000 }) ?? '';
  if (b.paused !== undefined) {
    if (b.paused !== 0 && b.paused !== 1 && typeof b.paused !== 'boolean') throw new HttpError(400, 'paused must be 0 or 1');
    p.paused = b.paused ? 1 : 0;
  }
  return p;
}

// Item rows as the desk shows them. The board already has rich summaries for
// live items; anything else gets a plain one built here.
export function summarize(hq: Hq, engine: EngineApi, items: Item[]): ItemSummary[] {
  let board: Board | null = null;
  try { board = engine.board(); } catch { board = null; }
  const known = new Map<number, ItemSummary>();
  if (board) for (const s of [...board.moving, ...board.waiting, ...board.stuck, ...board.done_today]) known.set(s.id, s);
  const projects = new Map(hq.store.listProjects().map(p => [p.id, p.name]));
  const open = new Map<number, number>();
  for (const d of hq.store.listDecisions({ status: 'open', limit: 500 })) if (d.item_id && !open.has(d.item_id)) open.set(d.item_id, d.id);
  return items.map(item => known.get(item.id) ?? {
    ...item,
    project_name: projects.get(item.project_id) ?? item.project_id,
    teammate_name: item.teammate ? hq.settings.teammates.find(t => t.id === item.teammate)?.name ?? item.teammate : null,
    waiting_on: '',
    latest_line: '',
    running_for_s: null,
    ran_as_warning: false,
    open_decision_id: open.get(item.id) ?? null,
  });
}

// Last N lines of a run log, reading at most 4 MB from the end. Logs live
// under the data dir; anything else is refused.
export function readTail(dataDir: string, logPath: string, lines: number): string {
  const root = resolve(dataDir);
  const full = resolve(root, logPath);
  if (full !== root && !full.startsWith(root + sep)) throw new HttpError(403, 'log is outside the data folder');
  let fd: number;
  try { fd = openSync(full, 'r'); } catch { return ''; }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
    const all = text.split('\n');
    if (all.length && all[all.length - 1] === '') all.pop();
    return all.slice(-lines).join('\n') + (all.length ? '\n' : '');
  } finally {
    closeSync(fd);
  }
}
