// Shared pieces for the scenario tests: temp git repos, a guard against real
// CLIs, an in-process box (real store, engine, HTTP server, Grok Bot bridge)
// driven only over HTTP and the team tools, and a fake Grok Bot that records
// what the box posts to it.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { DEFAULT_SETTINGS } from '../../src/config.ts';
import type { Settings, Secrets, TeammateConfig } from '../../src/config.ts';
import { Store } from '../../src/store/db.ts';
import { Bus } from '../../src/engine/hq.ts';
import type { Hq } from '../../src/engine/hq.ts';
import { Engine } from '../../src/engine/engine.ts';
import type { EngineOptions } from '../../src/engine/engine.ts';
import { createServer } from '../../src/main.ts';
import { startGrokbot } from '../../src/integrations/grokbot.ts';
import type { Notifier } from '../../src/integrations/grokbot.ts';
import type { Project } from '../../src/types.ts';

export const OWNER = 'scn-owner-token';
export const BOT = 'scn-grokbot-token';
export const DUET = 'scn-duet-token';
export const DUET2 = 'scn-duet2-token';
export const HOOK_SECRET = 'scn-github-secret';

export const mock: TeammateConfig = {
  id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice',
  models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 8,
};
export const duet: TeammateConfig = {
  id: 'duet', name: 'Duet', adapter: 'pull', enabled: true, vendor: 'anthropic', good_at: 'research',
  models: ['opus'], default_model: 'opus', default_effort: 'high', max_parallel: 2,
};

// A `claude` and a `grok` that only fail, first on PATH, so nothing this process
// or its children start can reach a real CLI by accident.
export function guardPath(dir: string): string {
  const bin = join(dir, 'guard-bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'grok']) {
    writeFileSync(join(bin, name), '#!/bin/sh\necho "scenario tests never start the real CLI" >&2\nexit 1\n');
    chmodSync(join(bin, name), 0o755);
  }
  if (!(process.env.PATH ?? '').startsWith(bin + delimiter)) process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
  return bin;
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// A repo on main with one commit. `union` makes MOCK_NOTES.md merge by union
// (each practice run appends a line to it; real teammates would rebase instead).
// `remote` adds a bare origin the box pushes to.
export function makeRepo(parent: string, name: string, o: { union?: boolean; remote?: boolean } = {}): { repo: string; bare: string | null } {
  const repo = join(parent, name);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  sh(repo, 'config', 'user.name', 'Test');
  sh(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), `# ${name}\n`);
  if (o.union) writeFileSync(join(repo, '.gitattributes'), 'MOCK_NOTES.md merge=union\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'init');
  let bare: string | null = null;
  if (o.remote) {
    bare = join(parent, `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    sh(repo, 'remote', 'add', 'origin', bare);
    sh(repo, 'push', '-q', 'origin', 'main');
  }
  return { repo, bare };
}

export async function waitFor<T>(what: string, fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000, every = 25): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { last = err; }
    await new Promise(r => setTimeout(r, every));
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${last instanceof Error ? last.message : String(last)})` : ''}`);
}

export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createHttpServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => res(p)); });
  });
}

export interface Reply { status: number; json: any; text: string }

// Talks to a box the way the desk, Grok Bot and a pull teammate do.
export class Client {
  base: string;
  constructor(base: string) { this.base = base; }

  async call(method: string, path: string, body?: unknown, token = OWNER, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await fetch(this.base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  }
  get(p: string, token = OWNER): Promise<Reply> { return this.call('GET', p, undefined, token); }
  post(p: string, b: unknown = {}, token = OWNER): Promise<Reply> { return this.call('POST', p, b, token); }
  async ok(method: 'GET' | 'POST', p: string, b?: unknown, token = OWNER): Promise<any> {
    const r = await this.call(method, p, method === 'POST' ? b ?? {} : undefined, token);
    assert.equal(r.status, 200, `${method} ${p}: ${r.text}`);
    return r.json;
  }

  async item(id: number): Promise<any> { return this.ok('GET', `/api/items/${id}`); }
  async stateOf(id: number): Promise<string> { return (await this.item(id)).item.state; }
  async openCard(id: number, kind: string): Promise<any> {
    const r = await this.ok('GET', `/api/decisions?status=open&item_id=${id}`);
    return r.decisions.find((d: any) => d.kind === kind);
  }
  waitState(id: number, state: string | string[], ms = 15_000): Promise<string> {
    const want = Array.isArray(state) ? state : [state];
    return waitFor(`#${id} to be ${want.join(' or ')}`, async () => { const s = await this.stateOf(id); return want.includes(s) ? s : null; }, ms);
  }
  waitCard(id: number, kind: string, ms = 15_000): Promise<any> {
    return waitFor(`a ${kind} card on #${id}`, () => this.openCard(id, kind), ms);
  }
  async answer(decisionId: number, key: string, note?: string): Promise<any> {
    return this.ok('POST', `/api/decisions/${decisionId}/answer`, { key, ...(note ? { note } : {}) });
  }
  async launch(o: Record<string, unknown>): Promise<number> {
    return (await this.ok('POST', '/api/launch', { teammate: 'mock', model: 'mock', effort: 'high', ...o })).item.id as number;
  }

  async rpc(token: string, method: string, params: unknown, id = 1): Promise<any> {
    const res = await fetch(`${this.base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  // A team tool's raw answer: { isError, text, json }.
  async toolRaw(token: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; json: any }> {
    const out = await this.rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(out.result, JSON.stringify(out));
    const text = String(out.result.content?.[0]?.text ?? '');
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* an error message */ }
    return { isError: !!out.result.isError, text, json };
  }
  async tool(token: string, name: string, args: Record<string, unknown>): Promise<any> {
    const r = await this.toolRaw(token, name, args);
    assert.ok(!r.isError, `${name}: ${r.text}`);
    return r.json;
  }
}

// What the box posted to Grok Bot.
export interface Post { at: number; body: any; signed: boolean }

export async function startHook(token: string): Promise<{ server: Server; url: string; posts: Post[]; close(): Promise<void> }> {
  const posts: Post[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const want = 'sha256=' + createHmac('sha256', token).update(raw).digest('hex');
      let body: any = null;
      try { body = JSON.parse(raw.toString('utf8')); } catch { /* keep null */ }
      posts.push({ at: Date.now(), body, signed: req.headers['x-hq-signature-256'] === want });
      res.writeHead(200).end('{}');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  return { server, url, posts, close: () => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); }) };
}

export interface BoxOptions {
  projects: (Partial<Project> & { id: string; name: string })[];
  settings?: Partial<Settings>;
  secrets?: Partial<Secrets>;
  engine?: EngineOptions;
  grokbotHook?: boolean;
}

export interface Box {
  dir: string;
  hq: Hq;
  engine: Engine;
  client: Client;
  posts: Post[];
  stop(): Promise<void>;
}

// A whole box in this process, on its own temp data dir and port.
export async function startBox(dir: string, o: BoxOptions): Promise<Box> {
  const hook = o.grokbotHook ? await startHook(BOT) : null;
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(dir, 'data'),
    public_url: 'https://hq.test',
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 0,
    merge_card_timeout_minutes: 0,
    teammates: [mock, duet],
    ...o.settings,
  };
  const secrets: Secrets = {
    ownerToken: OWNER, grokbotWebhookUrl: hook?.url ?? null, grokbotToken: BOT, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: HOOK_SECRET,
    mcpTokens: { duet: DUET }, ...o.secrets,
  };
  const store = new Store(settings.data_dir);
  const hq: Hq = { settings, secrets, store, bus: new Bus(store) };
  for (const p of o.projects) store.upsertProject({ default_branch: 'main', merge: 'owner', brief: 'Scenario project.', ...p });
  const engine = new Engine(hq, { tickMs: 200, ...o.engine });
  const server = createServer(hq, engine, { deskDir: join(dir, 'no-desk'), runTokenLookup: t => engine.callerForRunToken(t) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const client = new Client(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const grokbot: Notifier | null = hook ? startGrokbot(hq, { mergeWindowMs: 50, retryDelaysMs: [10, 10], timeoutMs: 2000 }) : null;
  engine.start();
  return {
    dir, hq, engine, client, posts: hook?.posts ?? [],
    async stop() {
      grokbot?.stop();
      engine.stop();
      await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); });
      await hook?.close();
    },
  };
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
