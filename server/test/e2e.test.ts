// End to end: the real HTTP server, the real engine, a temp git repo and the
// practice teammate, driven only over HTTP the way the desk, Grok Bot and a
// pull teammate drive it. A fake Grok Bot listens for what the box tells it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings, Secrets, TeammateConfig } from '../src/config.ts';
import { Store } from '../src/store/db.ts';
import { Bus } from '../src/engine/hq.ts';
import type { Hq } from '../src/engine/hq.ts';
import { Engine } from '../src/engine/engine.ts';
import { createServer } from '../src/main.ts';
import { startGrokbot } from '../src/integrations/grokbot.ts';
import type { Notifier } from '../src/integrations/grokbot.ts';
import type { HqEvent } from '../src/types.ts';

process.env.HQ_MOCK_DELAY_MS = '30';

const OWNER = 'e2e-owner-token';
const BOT = 'e2e-grokbot-token';
const DUET = 'e2e-duet-token';

let dir: string;
let repo: string;
let hq: Hq;
let engine: Engine;
let server: Server;
let base: string;
let cookie = '';
let grokbot: Notifier;
let hook: Server;
const posts: { at: number; body: Record<string, unknown>; signed: boolean }[] = [];
const streamed: HqEvent[] = [];
const sse = new AbortController();

const mock: TeammateConfig = {
  id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice',
  models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 4,
};
const duet: TeammateConfig = {
  id: 'duet', name: 'Duet', adapter: 'pull', enabled: true, vendor: 'anthropic', good_at: 'research',
  models: ['opus'], default_model: 'opus', default_effort: 'high', max_parallel: 2,
};

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function waitFor<T>(what: string, fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const get = (p: string) => call('GET', p);
const post = (p: string, b: unknown = {}) => call('POST', p, b);

async function item(id: number): Promise<any> {
  const r = await get(`/api/items/${id}`);
  assert.equal(r.status, 200, r.text);
  return r.json;
}
const stateOf = async (id: number): Promise<string> => (await item(id)).item.state;
async function openCard(id: number, kind: string): Promise<any> {
  const r = await get(`/api/decisions?status=open&item_id=${id}`);
  return r.json.decisions.find((d: any) => d.kind === kind);
}

async function mcp(token: string, method: string, params: unknown, id = 1): Promise<any> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}
async function tool(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const out = await mcp(token, 'tools/call', { name, arguments: args });
  assert.ok(out.result, JSON.stringify(out));
  assert.ok(!out.result.isError, out.result.content?.[0]?.text);
  return JSON.parse(out.result.content[0].text);
}

async function readStream(): Promise<void> {
  const res = await fetch(`${base}/api/stream`, { headers: { Cookie: cookie }, signal: sse.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = chunk.split('\n').find(l => l.startsWith('data: '));
        if (data && chunk.includes('event: hq')) streamed.push(JSON.parse(data.slice(6)) as HqEvent);
      }
    }
  } catch { /* aborted at the end */ }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hq-e2e-'));
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  sh(repo, 'config', 'user.name', 'Test');
  sh(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'init');

  // The fake Grok Bot.
  hook = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const want = 'sha256=' + createHmac('sha256', BOT).update(raw).digest('hex');
      posts.push({ at: Date.now(), body: JSON.parse(raw.toString('utf8')), signed: req.headers['x-hq-signature-256'] === want });
      res.writeHead(200).end('{}');
    });
  });
  await new Promise<void>(r => hook.listen(0, '127.0.0.1', () => r()));

  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(dir, 'data'),
    public_url: 'https://hq.test',
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 1,
    teammates: [mock, duet],
  };
  const secrets: Secrets = {
    ownerToken: OWNER, grokbotWebhookUrl: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`, grokbotToken: BOT,
    grokApiKey: null, grokApiBase: 'http://grok.invalid', telegramBotToken: null, telegramChatId: null, githubToken: null,
    githubWebhookSecret: null, mcpTokens: { duet: DUET },
  };
  const store = new Store(settings.data_dir);
  hq = { settings, secrets, store, bus: new Bus(store) };
  store.upsertProject({ id: 'demo', name: 'Demo', repo_path: repo, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner', brief: 'Practice.' });

  engine = new Engine(hq, { tickMs: 200 });
  server = createServer(hq, engine, { deskDir: join(dir, 'no-desk'), runTokenLookup: t => engine.callerForRunToken(t) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  grokbot = startGrokbot(hq, { mergeWindowMs: 50, retryDelaysMs: [10, 10], timeoutMs: 2000 });
  engine.start();
});

after(async () => {
  sse.abort();
  grokbot.stop();
  engine.stop();
  await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); });
  await new Promise<void>(r => { hook.close(() => r()); hook.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

test('the door: health is open, everything else needs the owner, login sets a cookie', async () => {
  assert.equal((await get('/health')).json.ok, true);
  assert.equal((await get('/api/board')).status, 401);
  assert.equal((await post('/api/login', { token: 'wrong' })).status, 401);
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: OWNER }) });
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie') ?? '';
  assert.match(set, /hq_session=.*HttpOnly/);
  cookie = set.split(';')[0];
  const board = await get('/api/board');
  assert.equal(board.status, 200);
  assert.ok(Array.isArray(board.json.needs_you));
  void readStream();
  // Keep saying something until the live stream carries it.
  await waitFor('the live stream', () => {
    if (streamed.some(e => e.type === 'test.ping')) return true;
    hq.bus.emit({ type: 'test.ping', summary: 'ping' });
    return false;
  }, 5000);
});

test('ask → plan card → starts by itself → merge card → merge → undo, all over HTTP', async () => {
  const asked = await post('/api/ask', { text: 'Add a practice note', project_id: 'demo' });
  assert.equal(asked.status, 200, asked.text);
  const id = asked.json.item.id as number;

  // He isn't at the desk, so Grok Bot hears about the plan card.
  const plan = await waitFor('plan card', () => openCard(id, 'plan'));
  assert.ok(plan.timeout_at, 'a reversible plan starts by itself');
  const told = await waitFor('Grok Bot told', () => posts.find(p => p.body.importance === 'needs_owner'));
  assert.equal(told.signed, true, 'posts are signed with GROKBOT_TOKEN');
  assert.equal((told.body.decision as { id: number } | null)?.id, plan.id);

  // Now he's at the desk: nothing but alarms goes to Grok Bot.
  assert.equal((await post('/api/presence')).status, 200);
  assert.equal((await get('/api/me')).json.present, true);
  const quietFrom = Date.now();

  const merge = await waitFor('merge card (the plan went ahead by itself)', () => openCard(id, 'merge'), 20_000);
  const decided = (await get(`/api/decisions?item_id=${id}`)).json.decisions.find((d: any) => d.kind === 'plan');
  assert.equal(decided.answered_via, 'timer');
  assert.equal(await stateOf(id), 'review');
  assert.match((await get(`/api/items/${id}/diff`)).json.patch, /MOCK_NOTES\.md/);

  const answered = await post(`/api/decisions/${merge.id}/answer`, { key: 'merge' });
  assert.equal(answered.status, 200, answered.text);
  await waitFor('merged', async () => (await stateOf(id)) === 'done');
  const done = (await item(id)).item;
  assert.ok(done.merge_sha);
  assert.match(sh(repo, 'log', '--oneline', '-n', '3'), new RegExp(`Merge #${id}: Add a practice note`));
  assert.equal(sh(repo, 'rev-parse', 'HEAD').trim(), done.merge_sha);

  const undo = await post(`/api/items/${id}/action`, { action: 'undo', note: 'not yet' });
  assert.equal(undo.status, 200, undo.text);
  await waitFor('undone', async () => (await stateOf(id)) === 'undone');
  assert.match(sh(repo, 'log', '-1', '--format=%s'), /^Revert/);

  await grokbot.flush();
  const later = posts.filter(p => p.at >= quietFrom + 50);
  assert.deepEqual(later.filter(p => p.body.importance !== 'alarm').map(p => p.body.text), [], 'while he is at the desk, only alarms go to Grok Bot');

  await waitFor('the stream carried the merge', () => streamed.some(e => e.type === 'item.merged' && e.item_id === id));
  assert.ok(streamed.some(e => e.type === 'decision.opened'));
});

test('launch to Duet → Duet picks it up and hands it back through the team tools', async () => {
  const launched = await post('/api/launch', { project_id: 'demo', teammate: 'duet', model: 'opus', effort: 'high', title: 'Ask testers how it feels', body: 'Find out', kind: 'research' });
  assert.equal(launched.status, 200, launched.text);
  const id = launched.json.item.id as number;
  assert.equal((await item(id)).item.waiting_on, 'Duet to pick it up');

  const init = await mcp(DUET, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'duet', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'hq');
  const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(noAuth.status, 401);

  const next = await tool(DUET, 'next_work', {});
  assert.deepEqual(next.map((i: any) => i.id), [id]);
  const claimed = await tool(DUET, 'claim', { item_id: id });
  assert.equal(claimed.state, 'running');
  await tool(DUET, 'handoff', { item_id: id, did: 'Testers like it.', evidence: 'three replies', not_done: 'nothing', unsure: 'nothing', next: 'nothing', review_wanted: false });
  await waitFor('done', async () => (await stateOf(id)) === 'done');
  assert.match((await item(id)).item.result, /Testers like it/);
});

test('launch fills in the teammate\'s own model and effort, and refuses empty work', async () => {
  const bare = await post('/api/launch', { project_id: 'demo', teammate: 'duet', body: 'Look over the onboarding copy\nand say what reads badly', kind: 'research' });
  assert.equal(bare.status, 200, bare.text);
  const it = bare.json.item;
  assert.deepEqual([it.title, it.model, it.effort], ['Look over the onboarding copy', 'opus', 'high']);
  assert.equal((await post(`/api/items/${it.id}/action`, { action: 'cancel' })).status, 200);

  const empty = await post('/api/launch', { project_id: 'demo', teammate: 'duet', body: '  ' });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /title or a brief/);
  assert.equal((await post('/api/launch', { project_id: 'demo', teammate: 'duet', body: 'x', attempts: 9 })).status, 400);
});

test('Grok Bot reads what needs him in plain text, with its own token only', async () => {
  const cardItem = (await post('/api/launch', { project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Needs a call', body: 'mock:question', kind: 'research' })).json.item.id as number;
  await waitFor('done', async () => (await stateOf(cardItem)) === 'done');
  const runToken = engine.mintRunToken('mock', 424242);
  await tool(runToken, 'ask_owner', { item_id: cardItem, question: 'Which name?', options: [{ key: 'a', label: 'Quiet' }, { key: 'b', label: 'Calm' }], default_key: 'a' });

  const anon = await fetch(`${base}/api/bot/needs-me`);
  assert.equal(anon.status, 401);
  const asOwner = await fetch(`${base}/api/bot/needs-me`, { headers: { Authorization: `Bearer ${OWNER}` } });
  assert.equal(asOwner.status, 401, 'the owner token is not the bot token');
  const res = await fetch(`${base}/api/bot/needs-me`, { headers: { Authorization: `Bearer ${BOT}` } });
  assert.equal(res.status, 200);
  const body = await res.json() as { text: string; decisions: unknown[] };
  assert.match(body.text, /Which name\?/);
  assert.match(body.text, /1\. Quiet \(default\)/);
  assert.match(body.text, /https:\/\/hq\.test\/items\//);
});

test('pause holds new work; resume lets it run', async () => {
  const paused = await post('/api/control', { action: 'pause' });
  assert.equal(paused.json.paused, true);
  assert.equal((await get('/health')).json.paused, true);

  const asked = (await post('/api/ask', { text: 'Plan me later', project_id: 'demo' })).json.item.id as number;
  const launched = (await post('/api/launch', { project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Waits for resume', body: 'mock:question', kind: 'research' })).json.item.id as number;
  await new Promise(r => setTimeout(r, 500));
  assert.equal(await stateOf(launched), 'queued');
  assert.equal((await item(launched)).runs.length, 0);
  assert.equal((await item(launched)).item.waiting_on, 'the box (paused)');
  assert.equal(await stateOf(asked), 'new', 'nothing is planned while paused');
  assert.equal((await item(asked)).item.waiting_on, 'the box (paused)');

  assert.equal((await post('/api/control', { action: 'resume' })).json.paused, false);
  await waitFor('ran after resume', async () => (await stateOf(launched)) === 'done');
  await waitFor('planned after resume', () => openCard(asked, 'plan'));
  assert.equal((await post(`/api/items/${asked}/action`, { action: 'cancel' })).status, 200);
});
