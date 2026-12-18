// The box's entry point: load settings, open the store, start the engine and
// the bridges, and serve the API, team tools, hooks and the desk.
import { createServer as createHttpServer } from 'node:http';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, readFileSync, statSync, existsSync } from 'node:fs';
import { resolve, join, extname, sep, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSettings, loadSecrets, ROOT } from './config.ts';
import { Store } from './store/db.ts';
import { Bus, log } from './engine/hq.ts';
import type { Hq } from './engine/hq.ts';
import type { EngineApi } from './engine/contract.ts';
import type { Project } from './types.ts';
import { pathOf, sendJson, sendError, sendText } from './api/router.ts';
import { requireOwner, requireBot, isLoopbackHost, AuthFailLimiter, callerAddress } from './api/auth.ts';
import { loginRouter, ownerRouter } from './api/routes.ts';
import { botRouter } from './api/bot.ts';
import { githubRouter } from './integrations/github.ts';
import { handleMcp } from './integrations/mcp.ts';
import { startGrokbot } from './integrations/grokbot.ts';
import { startAlarms, startHeartbeat } from './integrations/alarm.ts';
import { onShutdown, shutdown, requestRestart } from './lifecycle.ts';
import { readDeskBuild } from './deskbuild.ts';

export { requestRestart };

export const VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version); } catch { return '0.0.0'; }
})();

const STARTED = Date.now();

export interface ServerOptions {
  deskDir?: string;                                 // built desk (default desk/dist)
  runTokenLookup?: (token: string) => string | null; // per-run team-tool tokens from the engine
  authFails?: AuthFailLimiter;                       // bad tokens on /mcp, /api/bot, /hooks (default 20 per 10 min)
}

export function createServer(hq: Hq, engine: EngineApi, opts: ServerOptions = {}): Server {
  const deskDir = resolve(opts.deskDir ?? join(ROOT, 'desk', 'dist'));
  const login = loginRouter(hq);
  const owner = ownerRouter(hq, engine);
  const bot = botRouter(hq, engine);
  const github = githubRouter(hq, engine);
  const authFails = opts.authFails ?? new AuthFailLimiter();

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const path = pathOf(req);

    if (path === '/health') {
      sendJson(res, 200, { ok: true, version: VERSION, uptime_s: Math.round((Date.now() - STARTED) / 1000), paused: hq.store.getKv('paused') === '1' });
      return;
    }
    // The doors that may face the internet: an address that keeps sending bad tokens waits.
    if (path === '/mcp' || path.startsWith('/hooks/') || path === '/api/bot' || path.startsWith('/api/bot/')) {
      const who = callerAddress(req);
      const wait = who ? authFails.blocked(who) : 0;
      if (wait) {
        res.setHeader('Retry-After', String(wait));
        sendJson(res, 429, { error: 'too many bad tokens from this address; wait and try again' });
        return;
      }
      if (who) res.once('finish', () => { if (res.statusCode === 401) authFails.fail(who); });
    }
    if (path === '/mcp') { await handleMcp(hq, engine, req, res, VERSION, opts.runTokenLookup); return; }
    if (path.startsWith('/hooks/')) {
      if (!(await github.handle(req, res, path))) sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (path === '/api/bot' || path.startsWith('/api/bot/')) {
      try { requireBot(hq, req); } catch (err) { sendError(res, err); return; }
      if (!(await bot.handle(req, res, path, { caller: 'grokbot' }))) sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (path === '/api' || path.startsWith('/api/')) {
      if (await login.handle(req, res, path)) return;
      try { requireOwner(hq, req); } catch (err) { sendError(res, err); return; }
      if (!(await owner.handle(req, res, path, { caller: 'owner' }))) sendJson(res, 404, { error: 'not found' });
      return;
    }
    serveDesk(req, res, path, deskDir);
  }

  const server = createHttpServer((req, res) => {
    route(req, res).catch(err => sendError(res, err));
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  return server;
}

// ---- the desk (static files with a single-page-app fallback) ----

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
};

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>HQ</title>
<body style="font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">
<h1>HQ is running</h1><p>The desk hasn't been built yet. Run <code>npm run build</code> on the box, then reload.</p>
<p>The API is up: <a href="/health">/health</a>.</p></body>`;

function serveDesk(req: IncomingMessage, res: ServerResponse, path: string, root: string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return; }
  const index = join(root, 'index.html');
  if (!existsSync(index)) { sendText(res, 200, NOT_BUILT, 'text/html; charset=utf-8'); return; }

  let rel: string;
  try { rel = decodeURIComponent(path); } catch { sendJson(res, 400, { error: 'bad path' }); return; }
  if (rel.includes('\0')) { sendJson(res, 400, { error: 'bad path' }); return; }
  const full = resolve(root, '.' + posix.normalize('/' + rel));
  if (full !== root && !full.startsWith(root + sep)) { sendJson(res, 403, { error: 'forbidden' }); return; }

  let file = full;
  let st = statOrNull(file);
  if (!st?.isFile()) {
    // Missing files with an extension are real 404s; everything else is a desk route.
    if (extname(rel)) { sendJson(res, 404, { error: 'not found' }); return; }
    file = index;
    st = statOrNull(file);
    if (!st) { sendText(res, 200, NOT_BUILT, 'text/html; charset=utf-8'); return; }
  }
  const isAsset = rel.startsWith('/assets/');
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': Number(st.size),
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : file === index ? 'no-cache' : 'public, max-age=3600',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

function statOrNull(p: string): ReturnType<typeof statSync> | null {
  try { return statSync(p); } catch { return null; }
}

// ---- projects listed in the settings file ----

type SeedProject = Partial<Project> & { id: string; name: string };

const SEEDABLE: (keyof Project)[] = ['name', 'repo_path', 'remote', 'default_branch', 'checks', 'merge', 'brief', 'notes', 'paused'];
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const unset = (v: unknown): boolean => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

// Adds projects listed in settings. The desk (and the team) own a project once it
// exists, so seeding never undoes their edits. The box remembers what settings
// last said for each field ("seed:project:<id>"):
//   - a new project is created from settings;
//   - a field settings never gave before is filled only while it's still unset;
//   - a field settings changed since last time is updated only if nobody changed
//     it on the desk since (it still holds what settings last put there);
//   - anything changed or cleared on the desk stays as it is.
export function seedProjects(hq: Hq): void {
  const list = hq.settings.projects;
  if (!Array.isArray(list)) return;
  for (const raw of list as SeedProject[]) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.name !== 'string') { log('warn', 'skipping a project in settings without id and name'); continue; }
    const given: Partial<Record<keyof Project, unknown>> = {};
    for (const k of SEEDABLE) if (raw[k] !== undefined) given[k] = raw[k];
    const key = `seed:project:${raw.id}`;
    const existing = hq.store.getProject(raw.id);
    if (!existing) {
      hq.store.upsertProject({ ...(given as Partial<Project>), id: raw.id, name: raw.name });
      hq.store.setKv(key, JSON.stringify(given));
      continue;
    }
    let last: Partial<Record<keyof Project, unknown>> = {};
    try { last = JSON.parse(hq.store.getKv(key) || '{}'); } catch { last = {}; }
    const patch: Partial<Record<keyof Project, unknown>> = {};
    const remembered: Partial<Record<keyof Project, unknown>> = { ...last };
    for (const [k, v] of Object.entries(given) as [keyof Project, unknown][]) {
      const cur = existing[k];
      if (!(k in last)) {
        // Settings never gave this field before: fill it only if nobody has.
        if (unset(cur) && !unset(v)) patch[k] = v;
        remembered[k] = v;
      } else if (!same(v, last[k])) {
        // Settings changed this field: take the new value unless the desk changed it since.
        if (same(cur, last[k])) { patch[k] = v; remembered[k] = v; }
      }
    }
    if (Object.keys(patch).length) hq.store.upsertProject({ ...(patch as Partial<Project>), id: existing.id, name: (patch.name as string | undefined) ?? existing.name });
    hq.store.setKv(key, JSON.stringify(remembered));
  }
}

// What the pre-start desk build did (scripts/prestart.ts), said once on the timeline.
export function reportDeskBuild(hq: Hq): void {
  const r = readDeskBuild(join(hq.settings.data_dir, 'desk-build.json'));
  if (!r || hq.store.getKv('desk_build_reported') === r.at) return;
  hq.store.setKv('desk_build_reported', r.at);
  if (r.ok && r.built) {
    hq.bus.emit({ type: 'desk.rebuilt', importance: 'info', summary: `The desk was rebuilt before the box started (${r.reason})`, actor: 'box' });
  } else if (!r.ok) {
    const last = r.output.trim().split('\n').filter(Boolean).pop() ?? '';
    hq.bus.emit({
      type: 'desk.build_failed', importance: 'notable', actor: 'box',
      summary: `The desk wasn't rebuilt: ${r.reason}.${last ? ` Last line: ${last.slice(0, 200)}` : ''} Run \`npm run build\` on the box to see the whole error.`,
      data: { reason: r.reason, output: r.output },
    });
  }
}

// ---- running for real ----

interface EngineInstance extends EngineApi {
  start(): void;
  stop(): void;
  callerForRunToken?(token: string): string | null;
}

async function main(): Promise<void> {
  const settings = loadSettings();
  const secrets = loadSecrets();
  if (!isLoopbackHost(settings.host) && !secrets.ownerToken) {
    log('error', `refusing to listen on ${settings.host} without HQ_OWNER_TOKEN; set it in .env or bind to 127.0.0.1`);
    process.exit(1);
  }
  const store = new Store(settings.data_dir);
  const bus = new Bus(store);
  const hq: Hq = { settings, secrets, store, bus };
  seedProjects(hq);

  const enginePath = './engine/engine.ts'; // loaded late so the API layer never depends on engine internals
  const { Engine } = (await import(enginePath)) as { Engine: new (hq: Hq) => EngineInstance };
  const engine = new Engine(hq);

  const server = createServer(hq, engine, { runTokenLookup: t => engine.callerForRunToken?.(t) ?? null });
  const grokbot = startGrokbot(hq);
  const alarms = startAlarms(hq);
  const heartbeat = startHeartbeat(hq);

  onShutdown(async () => {
    await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); });
  });
  onShutdown(() => { grokbot.stop(); alarms.stop(); heartbeat.stop(); });
  onShutdown(() => engine.stop());

  server.on('error', err => {
    log('error', 'server error', err);
    void shutdown(1, 'could not serve');
  });
  server.listen(settings.port, settings.host, () => {
    log('info', `HQ ${VERSION} listening on http://${settings.host}:${settings.port}${secrets.ownerToken ? '' : ' (dev mode: this machine only)'}`);
  });
  engine.start();
  bus.emit({ type: 'box.started', summary: `The box started (version ${VERSION})`, importance: 'info' });
  reportDeskBuild(hq);

  process.on('SIGTERM', () => void shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => void shutdown(0, 'SIGINT'));
}

// A promise someone forgot to catch is a bug to fix, not a reason to drop every
// running teammate: log it loudly and keep serving. A thrown exception that
// nothing caught may have left state half-changed, so the box restarts cleanly.
function guardProcess(): void {
  process.on('unhandledRejection', reason => log('error', 'a promise failed with nobody listening (kept running)', reason));
  process.on('uncaughtException', err => {
    log('error', 'uncaught exception; restarting cleanly', err);
    requestRestart('uncaught exception');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  guardProcess();
  main().catch(err => {
    log('error', 'the box could not start', err);
    process.exit(1);
  });
}
