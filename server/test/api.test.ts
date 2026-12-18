// API, auth, SSE, Grok Bot bridge, alarms, MCP and GitHub hook tests, against
// a real HTTP server on an ephemeral port with a fake engine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings, Secrets } from '../src/config.ts';
import { Store } from '../src/store/db.ts';
import { Bus } from '../src/engine/hq.ts';
import type { Hq } from '../src/engine/hq.ts';
import type { EngineApi, Board, ItemDetail, TeamOps } from '../src/engine/contract.ts';
import type { Decision, Item } from '../src/types.ts';
import { createServer, seedProjects, reportDeskBuild } from '../src/main.ts';
import { prepareDesk, readDeskBuild } from '../src/deskbuild.ts';
import type { Step } from '../src/deskbuild.ts';
import { AuthFailLimiter } from '../src/api/auth.ts';
import { startGrokbot } from '../src/integrations/grokbot.ts';
import { startAlarms } from '../src/integrations/alarm.ts';
import { sseOptions } from '../src/api/sse.ts';
import { summarize } from '../src/api/routes.ts';
import { rememberPush } from '../src/engine/pushes.ts';

const OWNER = 'owner-secret-token';
const BOT = 'grokbot-secret-token';
const MUSE = 'muse-secret-token';
const GH = 'github-hook-secret';

let dir: string;
let hq: Hq;
let server: Server;
let base: string;
const calls: { op: string; caller?: string; args?: unknown }[] = [];

function fakeEngine(hq: Hq): EngineApi {
  const { store, bus } = hq;
  const ops: TeamOps = {
    board: (caller, project_id) => { calls.push({ op: 'board', caller, args: project_id }); return { projects: store.listProjects(), items: [], needs_you: store.listDecisions({ status: 'open' }).length }; },
    itemContext: (caller, id) => { calls.push({ op: 'itemContext', caller }); return engine.itemDetail(id); },
    fileItem: (caller, p) => { calls.push({ op: 'fileItem', caller, args: p }); return store.createItem({ ...p, outside_text: p.outside_text ? 1 : 0, source: 'teammate' }); },
    nextWork: caller => { calls.push({ op: 'nextWork', caller }); return []; },
    claim: (caller, id) => store.updateItem(id, { teammate: caller, state: 'running' }),
    handoff: (caller, id, h) => { calls.push({ op: 'handoff', caller, args: h }); return store.updateItem(id, { state: 'review' }); },
    askOwner: (caller, p) => store.createDecision({ ...p, kind: 'question', asked_by: caller }),
    addNote: (caller, p) => store.addNote({ project_id: p.project_id, item_id: p.item_id ?? null, run_id: null, author: caller, kind: p.kind ?? 'context', body: p.body }),
    wake: (caller, p) => store.getItem(p.item_id)!,
    updateProjectNotes: (caller, p) => { calls.push({ op: 'updateProjectNotes', caller, args: p }); return store.upsertProject({ id: p.project_id, name: store.getProject(p.project_id)!.name, notes: p.notes }); },
  };
  const engine: EngineApi = {
    ask(text, opts) {
      const item = store.createItem({ project_id: opts.project_id ?? 'hq', title: text.split('\n')[0].slice(0, 80), body: text, source: opts.source, outside_text: opts.outside_text ? 1 : 0 });
      bus.emit({ type: 'item.created', summary: `New: ${item.title}`, item_id: item.id, project_id: item.project_id, actor: opts.actor ?? 'owner' });
      return item;
    },
    launch: opts => store.createItem({ project_id: opts.project_id, title: opts.title ?? opts.body, body: opts.body, teammate: opts.teammate }),
    answer(id, key, note, via) {
      if (key === 'explode') throw new Error('engine says no');
      return store.updateDecision(id, { status: 'answered', answer: key, answer_note: note, answered_via: via, answered_at: new Date().toISOString() });
    },
    itemAction(id, action) {
      if (action === 'undo') return store.updateItem(id, { state: 'undone' });
      return store.getItem(id)!;
    },
    items(f) { return summarize(hq, engine, store.listItems(f)); },
    board(): Board {
      return {
        needs_you: store.listDecisions({ status: 'open' }), moving: [], waiting: [], stuck: [], done_today: [],
        paused: store.getKv('paused') === '1', quiet: store.getKv('quiet') === '1', owner_present: false,
        meters: { runs_today: 0, active_runs: 0, cost_today_usd: 0, cost_week_usd: 0 },
        numbers: { pickup_minutes_median: null, retries_per_change: null, undo_rate: null, owner_decisions_7d: 0 },
      };
    },
    itemDetail(id): ItemDetail {
      const item = store.getItem(id);
      if (!item) throw new Error(`item ${id} not found`);
      return { item: { ...item, project_name: 'HQ', teammate_name: null, waiting_on: '', latest_line: '', running_for_s: null, ran_as_warning: false, open_decision_id: null }, project: store.getProject(item.project_id)!, children: [], runs: [], events: [], notes: [], decisions: [], diffstat: null, follow_ups: [] };
    },
    diff: () => 'diff --git a/x b/x\n',
    team: () => ({ teammates: [], record: [], lessons: [] }),
    since: ts => ({ since: ts, lines: ['Merged #1: thing'], done: [], needs_you: [], alarms: [] }),
    control(action) {
      if (action === 'pause') store.setKv('paused', '1');
      if (action === 'resume') store.setKv('paused', '0');
      if (action === 'quiet') store.setKv('quiet', '1');
      if (action === 'normal') store.setKv('quiet', '0');
      return { paused: store.getKv('paused') === '1', quiet: store.getKv('quiet') === '1' };
    },
    ops,
  };
  return engine;
}

function makeHq(): Hq {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    data_dir: dir,
    public_url: 'https://hq.test/',
    github: { enabled: true, bot_login: 'hq-bot', repos: { 'vaan/hq': 'hq' } } as Settings['github'],
    teammates: [{ id: 'claude', name: 'Claude', adapter: 'mock', enabled: true, vendor: 'anthropic', good_at: '', models: ['opus'], default_model: 'opus', default_effort: 'high', max_parallel: 2 }],
  };
  (settings as unknown as { projects: unknown }).projects = [{ id: 'hq', name: 'HQ', brief: 'from settings', checks: ['npm test'] }];
  const secrets: Secrets = {
    ownerToken: OWNER, grokbotWebhookUrl: 'http://grokbot.test/hook', grokbotToken: BOT, grokApiKey: null, grokApiBase: '',
    telegramBotToken: 'tg-token', telegramChatId: '42', githubToken: null, githubWebhookSecret: GH, mcpTokens: { muse: MUSE },
  };
  const store = new Store(dir);
  return { settings, secrets, store, bus: new Bus(store) };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hq-api-'));
  hq = makeHq();
  seedProjects(hq);
  const desk = join(dir, 'desk');
  mkdirSync(join(desk, 'assets'), { recursive: true });
  writeFileSync(join(desk, 'index.html'), '<!doctype html><title>desk</title>');
  writeFileSync(join(desk, 'assets', 'app-123.js'), 'console.log(1)');
  writeFileSync(join(dir, 'secret.txt'), 'nope');
  server = createServer(hq, fakeEngine(hq), { deskDir: desk, runTokenLookup: t => (t === 'run-token-1' ? 'claude' : null) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>(r => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const owner = { Authorization: `Bearer ${OWNER}` };
const json = { 'Content-Type': 'application/json' };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = owner): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + path, { method, headers: { ...json, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, body: parsed, res };
}

// ---- health, auth ----

test('health is open', async () => {
  const r = await call('GET', '/health', undefined, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.paused, false);
});

test('owner routes refuse without auth', async () => {
  assert.equal((await call('GET', '/api/board', undefined, {})).status, 401);
  assert.equal((await call('GET', '/api/board', undefined, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await call('GET', '/api/board', undefined, { Cookie: 'hq_session=abc.def.ghi' })).status, 401);
  // The Grok Bot token is not an owner token, and vice versa.
  assert.equal((await call('GET', '/api/board', undefined, { Authorization: `Bearer ${BOT}` })).status, 401);
  assert.equal((await call('GET', '/api/bot/needs-me', undefined, owner)).status, 401);
});

test('login sets a signed HttpOnly cookie that works', async () => {
  assert.equal((await call('POST', '/api/login', { token: 'wrong' }, {})).status, 401);
  const r = await call('POST', '/api/login', { token: OWNER }, {});
  assert.equal(r.status, 200);
  const cookie = r.res.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^hq_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  const session = cookie.split(';')[0];
  const b = await call('GET', '/api/board', undefined, { Cookie: session });
  assert.equal(b.status, 200);
  assert.ok(Array.isArray(b.body.needs_you));
  // A tampered cookie fails.
  assert.equal((await call('GET', '/api/me', undefined, { Cookie: session.slice(0, -2) + 'xx' })).status, 401);
  // Cross-site writes with the cookie are refused; same-site ones pass.
  const host = new URL(base).host;
  assert.equal((await call('POST', '/api/presence', {}, { Cookie: session, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/presence', {}, { Cookie: session, Origin: `http://${host}` })).status, 200);
  // Over https (behind a proxy) the cookie is Secure.
  const s = await call('POST', '/api/login', { token: OWNER }, { 'X-Forwarded-Proto': 'https' });
  assert.match(s.res.headers.get('set-cookie') ?? '', /; Secure$/);
});

// ---- owner routes ----

test('ask files an item and checks its input', async () => {
  const r = await call('POST', '/api/ask', { text: 'Make the board faster', project_id: 'hq' });
  assert.equal(r.status, 200);
  assert.equal(r.body.item.title, 'Make the board faster');
  assert.equal((await call('POST', '/api/ask', { text: '   ' })).status, 400);
  assert.equal((await call('POST', '/api/ask', { text: 'x', project_id: 'nope' })).status, 404);
  assert.equal((await call('POST', '/api/ask', [1, 2])).status, 400);
  const bad = await fetch(base + '/api/ask', { method: 'POST', headers: { ...json, ...owner }, body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await fetch(base + '/api/ask', { method: 'POST', headers: { ...json, ...owner }, body: JSON.stringify({ text: 'x'.repeat(2_000_000) }) });
  assert.equal(big.status, 413);
});

test('items, item detail, diff and actions', async () => {
  const items = await call('GET', '/api/items?project_id=hq&limit=10');
  assert.equal(items.status, 200);
  assert.ok(items.body.items.length >= 1);
  assert.equal(items.body.items[0].project_name, 'HQ');
  const id = items.body.items[0].id;
  assert.equal((await call('GET', `/api/items/${id}`)).body.item.id, id);
  assert.equal((await call('GET', '/api/items/9999')).status, 404);
  assert.equal((await call('GET', '/api/items/abc')).status, 400);
  assert.match((await call('GET', `/api/items/${id}/diff`)).body.patch, /^diff/);
  assert.equal((await call('POST', `/api/items/${id}/action`, { action: 'explode' })).status, 400);
  assert.equal((await call('POST', `/api/items/${id}/action`, { action: 'retry' })).status, 200);
  assert.equal((await call('GET', '/api/items?state=bogus')).status, 400);
});

test('answering decisions, one by one and in a batch', async () => {
  const d = hq.store.createDecision({ kind: 'merge', question: 'Merge #1?', options: [{ key: 'merge', label: 'Merge' }, { key: 'changes', label: 'Ask for changes' }], default_key: 'merge' });
  assert.equal((await call('POST', `/api/decisions/${d.id}/answer`, { key: 'nope' })).status, 400);
  const r = await call('POST', `/api/decisions/${d.id}/answer`, { key: 'changes', note: 'tighten it' });
  assert.equal(r.status, 200);
  assert.equal(r.body.decision.answer, 'changes');
  assert.equal(r.body.decision.answered_via, 'desk');
  assert.equal((await call('POST', `/api/decisions/${d.id}/answer`, { key: 'merge' })).status, 409);

  const safe = hq.store.createDecision({ kind: 'plan', question: 'Start?', options: [{ key: 'go', label: 'Go' }], default_key: 'go' });
  const risky = hq.store.createDecision({ kind: 'question', question: 'Buy?', options: [{ key: 'buy', label: 'Buy' }], default_key: 'buy', risk: 'money' });
  const b = await call('POST', '/api/decisions/batch', { ids: [safe.id, risky.id, d.id] });
  assert.deepEqual(b.body.answered, [safe.id]);
  assert.deepEqual(b.body.skipped.map((s: { id: number }) => s.id), [risky.id, d.id]);
  const b2 = await call('POST', '/api/decisions/batch', { ids: [risky.id], confirm_risky: true });
  assert.deepEqual(b2.body.answered, [risky.id]);
  assert.ok((await call('GET', '/api/decisions?status=answered')).body.decisions.length >= 3);
});

test('projects: settings seed, create, patch', async () => {
  const list = await call('GET', '/api/projects');
  assert.equal(list.body.projects[0].brief, 'from settings');
  assert.equal((await call('POST', '/api/projects', { id: 'Bad Id', name: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/projects', { id: 'hq', name: 'dup' })).status, 409);
  const c = await call('POST', '/api/projects', { id: 'pm', name: 'PM', checks: ['npm test'], merge: 'auto' });
  assert.equal(c.status, 200);
  assert.deepEqual(c.body.project.checks, ['npm test']);
  const p = await call('PATCH', '/api/projects/hq', { brief: 'the team edited this', merge: 'auto' });
  assert.equal(p.body.project.brief, 'the team edited this');
  assert.equal((await call('PATCH', '/api/projects/hq', { merge: 'sometimes' })).status, 400);
  // Seeding again does not overwrite what was edited.
  seedProjects(hq);
  assert.equal(hq.store.getProject('hq')!.brief, 'the team edited this');
});

test('seeding from settings never undoes what was changed on the desk', async () => {
  const saved = hq.settings.projects;
  try {
    hq.settings.projects = [{ id: 'seedy', name: 'Seedy', brief: 'first brief', checks: ['npm test'], default_branch: 'main' }];
    seedProjects(hq);
    assert.deepEqual(hq.store.getProject('seedy')!.checks, ['npm test']);
    // The owner clears the checks and edits the brief on the desk.
    assert.equal((await call('PATCH', '/api/projects/seedy', { checks: [], brief: 'desk brief' })).status, 200);
    seedProjects(hq);
    assert.deepEqual(hq.store.getProject('seedy')!.checks, [], 'a field cleared on the desk stays cleared');
    assert.equal(hq.store.getProject('seedy')!.brief, 'desk brief');
    // Later the settings file changes: untouched fields follow it, edited ones don't, new ones fill only if unset.
    hq.settings.projects = [{ id: 'seedy', name: 'Seedy', brief: 'second brief', checks: ['npm run all'], default_branch: 'trunk', notes: 'from settings', remote: 'origin' }];
    hq.store.upsertProject({ id: 'seedy', name: 'Seedy', remote: 'upstream' });
    seedProjects(hq);
    const p = hq.store.getProject('seedy')!;
    assert.equal(p.default_branch, 'trunk', 'a field nobody changed follows the settings file');
    assert.equal(p.brief, 'desk brief');
    assert.deepEqual(p.checks, []);
    assert.equal(p.notes, 'from settings', 'a new field fills while unset');
    assert.equal(p.remote, 'upstream', 'a new field never replaces a value set on the desk');
    seedProjects(hq);
    assert.equal(hq.store.getProject('seedy')!.remote, 'upstream', 'and stays that way on the next start');
  } finally {
    hq.settings.projects = saved;
    hq.store.db.prepare('DELETE FROM projects WHERE id = ?').run('seedy');
  }
});

test('presence moves "last visit" only after a real break', async () => {
  const old = new Date(Date.now() - 2 * 3600_000).toISOString();
  hq.store.setKv('owner_seen_at', old);
  await call('POST', '/api/presence', {});
  assert.equal(hq.store.getKv('owner_last_visit_at'), old);
  const seen = hq.store.getKv('owner_seen_at')!;
  await call('POST', '/api/presence', {});
  assert.equal(hq.store.getKv('owner_last_visit_at'), old); // a minute later: unchanged
  assert.ok(seen <= hq.store.getKv('owner_seen_at')!);
  const since = await call('GET', '/api/since');
  assert.equal(since.body.since, old);
  assert.equal((await call('GET', '/api/since?ts=yesterday')).status, 400);
  assert.equal((await call('GET', '/api/me')).body.present, true);
  hq.store.setKv('owner_seen_at', old); // leave the desk so later tests see him away
});

test('settings show which secrets are set, never their values', async () => {
  const r = await call('GET', '/api/settings');
  assert.equal(r.body.secrets_set.HQ_OWNER_TOKEN, true);
  assert.equal(r.body.secrets_set.GITHUB_TOKEN, false);
  assert.equal(r.body.secrets_set.HQ_MCP_TOKEN_MUSE, true);
  const text = JSON.stringify(r.body);
  for (const s of [OWNER, BOT, MUSE, GH, 'tg-token']) assert.ok(!text.includes(s));
});

test('control and run log tail', async () => {
  assert.deepEqual((await call('POST', '/api/control', { action: 'pause' })).body, { paused: true, quiet: false });
  assert.equal((await call('GET', '/health', undefined, {})).body.paused, true);
  await call('POST', '/api/control', { action: 'resume' });
  assert.equal((await call('POST', '/api/control', { action: 'explode' })).status, 400);

  const item = hq.store.listItems()[0];
  writeFileSync(join(dir, 'run1.log'), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  const run = hq.store.createRun({ item_id: item.id, project_id: 'hq', teammate: 'claude', role: 'builder', adapter: 'mock', model_requested: 'opus', effort_requested: 'high', log_path: join(dir, 'run1.log') });
  const r = await fetch(`${base}/api/runs/${run.id}/log?tail=3`, { headers: owner });
  assert.equal(await r.text(), 'line 48\nline 49\nline 50\n');
  const outside = hq.store.createRun({ item_id: item.id, project_id: 'hq', teammate: 'claude', role: 'builder', adapter: 'mock', model_requested: 'opus', effort_requested: 'high', log_path: '/etc/passwd' });
  assert.equal((await fetch(`${base}/api/runs/${outside.id}/log`, { headers: owner })).status, 403);
  assert.equal((await call('GET', `/api/runs?item_id=${item.id}`)).body.runs.length, 2);
});

// ---- live stream ----

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, ms = 3000): Promise<string> {
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + ms;
  while (!buf.includes(needle)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got: ${buf}`);
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
  }
  return buf;
}

test('SSE stream gets emitted events, pings, and replays missed ones', async () => {
  sseOptions.pingMs = 50;
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { headers: owner, signal: ctrl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = res.body!.getReader();
  await readUntil(reader, 'retry:');
  const ev = hq.bus.emit({ type: 'test.hello', summary: 'hello desk' });
  const got = await readUntil(reader, 'hello desk');
  assert.match(got, new RegExp(`id: ${ev.id}\\nevent: hq\\ndata: \\{.*"type":"test.hello"`));
  await readUntil(reader, ': ping');
  ctrl.abort();

  // Reconnect with Last-Event-ID: events after it come first.
  const ev2 = hq.bus.emit({ type: 'test.missed', summary: 'you missed this' });
  const ctrl2 = new AbortController();
  const res2 = await fetch(`${base}/api/stream`, { headers: { ...owner, 'Last-Event-ID': String(ev.id) }, signal: ctrl2.signal });
  const replay = await readUntil(res2.body!.getReader(), 'you missed this');
  assert.ok(replay.includes(`id: ${ev2.id}`));
  assert.ok(!replay.includes('hello desk'));
  ctrl2.abort();
  sseOptions.pingMs = 25_000;
});

// ---- team tools (MCP) ----

async function rpc(body: unknown, token = MUSE): Promise<{ status: number; body: any }> {
  const r = await call('POST', '/mcp', body, { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' });
  return { status: r.status, body: r.body };
}

test('MCP: auth, initialize, tools/list, tools/call', async () => {
  assert.equal((await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, {})).status, 401);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'nope')).status, 401);
  assert.equal((await fetch(base + '/mcp', { headers: { Authorization: `Bearer ${MUSE}` } })).status, 405);
  assert.equal((await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: `Bearer ${MUSE}`, Origin: 'https://evil.example' })).status, 403);

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.equal(init.body.result.serverInfo.name, 'hq');
  assert.deepEqual(Object.keys(init.body.result.capabilities), ['tools']);
  const future = await rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal(future.body.result.protocolVersion, '2025-06-18');

  const note = await call('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { Authorization: `Bearer ${MUSE}` });
  assert.equal(note.status, 202);
  assert.equal(note.body, '');

  const list = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const names = list.body.result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names, ['board', 'item_context', 'file_item', 'next_work', 'claim', 'handoff', 'ask_owner', 'add_note', 'update_project_notes', 'wake']);
  for (const t of list.body.result.tools) assert.equal(t.inputSchema.type, 'object');

  const board = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'board', arguments: { project_id: 'hq' } } });
  assert.equal(board.body.result.isError, undefined);
  const parsed = JSON.parse(board.body.result.content[0].text);
  assert.equal(parsed.projects.length, 2);
  assert.deepEqual(calls.at(-1), { op: 'board', caller: 'muse', args: 'hq' });

  // A per-run token identifies the teammate.
  await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'next_work', arguments: {} } }, 'run-token-1');
  assert.deepEqual(calls.at(-1), { op: 'nextWork', caller: 'claude' });

  // Bad arguments come back as a tool error the model can read and fix.
  const bad = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'file_item', arguments: { project_id: 'hq', title: 'x' } } });
  assert.equal(bad.body.result.isError, true);
  assert.match(bad.body.result.content[0].text, /body is required/);
  const ask = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask_owner', arguments: { question: 'Buy the domain?', options: [{ key: 'buy', label: 'Buy ($12)' }, { key: 'skip', label: 'Skip' }], default_key: 'nope', risk: 'money' } } });
  assert.equal(ask.body.result.isError, true);
  const unknown = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'launch_rockets' } });
  assert.equal(unknown.body.error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 9, method: 'resources/list' })).body.error.code, -32601);
});

test('MCP: batches and parse errors', async () => {
  const b = await rpc([
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'file_item', arguments: { project_id: 'hq', title: 'Follow-up', body: 'Found a thing', parent_id: null } } },
  ]);
  assert.equal(b.status, 200);
  assert.equal(b.body.length, 2);
  assert.deepEqual(b.body[0], { jsonrpc: '2.0', id: 'a', result: {} });
  assert.equal(JSON.parse(b.body[1].result.content[0].text).title, 'Follow-up');
  const r = await fetch(base + '/mcp', { method: 'POST', headers: { ...json, Authorization: `Bearer ${MUSE}` }, body: '{oops' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, -32700);
});

// ---- Grok Bot routes ----

const bot = { Authorization: `Bearer ${BOT}` };

test('Grok Bot: needs-me, answer by number, say, control, undo, since', async () => {
  for (const d of hq.store.listDecisions({ status: 'open' })) hq.store.updateDecision(d.id, { status: 'withdrawn' });
  assert.equal((await call('GET', '/api/bot/needs-me', undefined, bot)).body.text, 'Nothing needs you right now.');
  const item = hq.store.createItem({ project_id: 'hq', title: 'Faster board' });
  const d = hq.store.createDecision({ item_id: item.id, kind: 'merge', question: 'Merge "Faster board"?', facts: 'Checks passed 3/3.', options: [{ key: 'merge', label: 'Merge' }, { key: 'changes', label: 'Ask for changes' }], default_key: 'merge' });
  const n = await call('GET', '/api/bot/needs-me', undefined, bot);
  assert.match(n.body.text, /^1 thing needs you:/);
  assert.ok(n.body.text.includes('1. Merge (default)  2. Ask for changes'));
  assert.ok(n.body.text.includes(`https://hq.test/items/${item.id}`));

  assert.equal((await call('POST', '/api/bot/answer', { decision_id: d.id, choice: 3 }, bot)).status, 400);
  const a = await call('POST', '/api/bot/answer', { decision_id: d.id, choice: 2 }, bot);
  assert.equal(a.body.decision.answer, 'changes');
  assert.equal(a.body.decision.answered_via, 'grokbot');
  assert.equal(a.body.text, `Done: #${d.id} → Ask for changes.`);
  assert.match((await call('POST', '/api/bot/answer', { decision_id: d.id, key: 'merge' }, bot)).body.text, /already answered/);

  const s = await call('POST', '/api/bot/say', { text: 'Look into the flaky test' }, bot);
  assert.equal(s.body.item.source, 'grokbot');
  assert.match(s.body.text, /^Got it, filed as #\d+/);
  assert.match((await call('POST', '/api/bot/control', { action: 'quiet' }, bot)).body.text, /Quiet mode on/);
  await call('POST', '/api/bot/control', { action: 'normal' }, bot);

  assert.equal((await call('POST', '/api/bot/undo', {}, bot)).body.text, 'There is no merge to undo.');
  hq.store.updateItem(item.id, { state: 'done', merge_sha: 'abc123' });
  const u = await call('POST', '/api/bot/undo', undefined, bot);
  assert.equal(u.body.item.state, 'undone');
  assert.match(u.body.text, /^Undoing #/);
  assert.equal((await call('GET', '/api/bot/since', undefined, bot)).body.text, 'Merged #1: thing');
});

// ---- GitHub ----

function gh(event: string, payload: unknown, secret = GH): Promise<{ status: number; body: any }> {
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  return fetch(base + '/hooks/github', { method: 'POST', headers: { ...json, 'X-GitHub-Event': event, 'X-Hub-Signature-256': sig }, body: raw })
    .then(async r => ({ status: r.status, body: await r.json() }));
}

test('GitHub hook: signature, issues, pushes, checks', async () => {
  assert.equal((await gh('ping', { zen: 'hi' }, 'wrong-secret')).status, 401);
  assert.equal((await fetch(base + '/hooks/github', { method: 'POST', headers: { ...json, 'X-GitHub-Event': 'ping' }, body: '{}' })).status, 401);
  assert.equal((await gh('ping', { zen: 'hi' })).body.pong, true);

  const repository = { full_name: 'vaan/hq', default_branch: 'main' };
  const issue = { number: 7, title: 'Desk is slow on phone', body: 'Takes 5s', html_url: 'https://github.com/vaan/hq/issues/7', user: { login: 'vaan' }, labels: [{ name: 'hq' }] };
  const opened = await gh('issues', { action: 'opened', issue, repository, sender: { login: 'vaan' } });
  assert.ok(opened.body.item_id);
  const filed = hq.store.getItem(opened.body.item_id)!;
  assert.equal(filed.project_id, 'hq');
  assert.equal(filed.outside_text, 0);
  assert.match(filed.body, /Takes 5s/);
  assert.equal((await gh('issues', { action: 'labeled', label: { name: 'hq' }, issue, repository, sender: { login: 'vaan' } })).body.duplicate, true);
  assert.ok((await gh('issues', { action: 'opened', issue: { ...issue, number: 8, labels: [] }, repository, sender: { login: 'vaan' } })).body.ignored);

  const byBox = await gh('push', { ref: 'refs/heads/main', repository, sender: { login: 'hq-bot' }, commits: [{}] });
  assert.equal(byBox.body.ignored, 'pushed by the box');
  // With no bot login set, the box still knows its own pushes by the commit it remembers pushing.
  const login = hq.settings.github.bot_login;
  hq.settings.github.bot_login = '';
  try {
    const sha = 'c0ffee'.repeat(6) + 'abcd';
    rememberPush(hq, sha);
    const own = await gh('push', { ref: 'refs/heads/main', repository, sender: { login: 'deploy-key-user' }, commits: [{}], before: 'a'.repeat(40), after: sha });
    assert.equal(own.body.ignored, 'pushed by the box');
    const other = await gh('push', { ref: 'refs/heads/main', repository, sender: { login: 'deploy-key-user' }, commits: [{}], before: sha, after: 'b'.repeat(40) });
    assert.equal(hq.store.getEvent(other.body.event_id)!.type, 'github.push_to_main', 'a commit the box never pushed is an outside push');
  } finally {
    hq.settings.github.bot_login = login;
  }
  const pushed = await gh('push', { ref: 'refs/heads/main', repository, sender: { login: 'vaan' }, commits: [{}, {}], before: 'a', after: 'b' });
  const ev = hq.store.getEvent(pushed.body.event_id)!;
  assert.equal(ev.type, 'github.push_to_main');
  assert.equal(ev.importance, 'needs_owner');
  assert.equal(ev.project_id, 'hq');
  assert.ok((await gh('push', { ref: 'refs/heads/feature', repository, sender: { login: 'vaan' } })).body.ignored);

  hq.store.updateItem(filed.id, { branch: 'hq/7-desk' });
  const check = await gh('check_run', { action: 'completed', repository, check_run: { name: 'test', conclusion: 'failure', head_sha: 'b', check_suite: { head_branch: 'hq/7-desk' } } });
  const cev = hq.store.getEvent(check.body.event_id)!;
  assert.equal(cev.type, 'github.check');
  assert.equal(cev.item_id, filed.id);
  assert.equal(cev.importance, 'notable');
});

// ---- desk static files ----

test('desk: assets, SPA fallback, no traversal', async () => {
  const asset = await fetch(base + '/assets/app-123.js');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const spa = await fetch(base + '/items/42');
  assert.equal(spa.status, 200);
  assert.equal(spa.headers.get('cache-control'), 'no-cache');
  assert.match(await spa.text(), /<title>desk<\/title>/);
  assert.equal((await fetch(base + '/assets/missing.js')).status, 404);
  for (const p of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
    const r = await fetch(base + p);
    assert.ok(!(await r.text()).includes('nope'), p);
  }
  assert.equal((await call('GET', '/api/nothing-here')).status, 404);
});

// ---- outbound: Grok Bot notifier and Telegram alarms ----

function fakeFetch(statuses: number[] = []): { fn: typeof fetch; sent: { url: string; body: any; headers: Record<string, string> }[] } {
  const sent: { url: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
    const status = statuses.length ? statuses.shift()! : 200;
    return new Response('{}', { status });
  }) as typeof fetch;
  return { fn, sent };
}

test('Grok Bot notifier merges, filters and signs', async () => {
  const f = fakeFetch();
  const n = startGrokbot(hq, { fetch: f.fn, mergeWindowMs: 10_000, retryDelaysMs: [0, 0] });
  try {
    const item = hq.store.createItem({ project_id: 'hq', title: 'Thing' });
    hq.bus.emit({ type: 'run.progress', summary: 'just info', item_id: item.id });
    hq.bus.emit({ type: 'checks.passed', summary: 'Checks passed', item_id: item.id, project_id: 'hq', importance: 'notable' });
    hq.bus.emit({ type: 'review.done', summary: 'Review found nothing', item_id: item.id, project_id: 'hq', importance: 'notable' });
    await n.flush();
    assert.equal(f.sent.length, 1);
    const msg = f.sent[0].body;
    assert.equal(msg.text, 'HQ: Checks passed; Review found nothing');
    assert.equal(msg.events.length, 2);
    assert.equal(msg.desk_url, `https://hq.test/items/${item.id}`);
    const sig = 'sha256=' + createHmac('sha256', BOT).update(JSON.stringify(msg)).digest('hex');
    assert.equal(f.sent[0].headers['X-HQ-Signature-256'], sig);

    // needs_owner goes at once, with the card and numbered choices.
    const d = hq.store.createDecision({ item_id: item.id, kind: 'merge', question: 'Merge?', options: [{ key: 'merge', label: 'Merge' }, { key: 'changes', label: 'Changes' }], default_key: 'merge' });
    hq.bus.emit({ type: 'decision.opened', summary: 'Merge Thing?', item_id: item.id, importance: 'needs_owner', data: { decision_id: d.id } });
    await n.flush();
    assert.equal(f.sent.length, 2);
    assert.deepEqual(f.sent[1].body.decision, { id: d.id, question: 'Merge?', choices: [{ n: 1, key: 'merge', label: 'Merge' }, { n: 2, key: 'changes', label: 'Changes' }], default: 1 });

    // Quiet mode: notable stays home, needs_owner still goes.
    hq.store.setKv('quiet', '1');
    hq.bus.emit({ type: 'x', summary: 'notable while quiet', importance: 'notable' });
    await n.flush();
    assert.equal(f.sent.length, 2);
    hq.store.setKv('quiet', '0');

    // At the desk: only alarms.
    hq.store.setKv('owner_seen_at', new Date().toISOString());
    hq.bus.emit({ type: 'x', summary: 'needs him but he is here', importance: 'needs_owner' });
    hq.bus.emit({ type: 'x', summary: 'fire', importance: 'alarm' });
    await n.flush();
    assert.equal(f.sent.length, 3);
    assert.equal(f.sent[2].body.importance, 'alarm');
    hq.store.setKv('owner_seen_at', new Date(Date.now() - 3600_000).toISOString());
  } finally {
    n.stop();
  }
});

test('Grok Bot notifier retries, then raises an alarm once', async () => {
  const f = fakeFetch(Array(30).fill(503));
  const n = startGrokbot(hq, { fetch: f.fn, mergeWindowMs: 10, retryDelaysMs: [0, 0] });
  const alarms: string[] = [];
  const off = hq.bus.on(e => { if (e.type === 'grokbot.unreachable') alarms.push(e.importance); });
  try {
    for (let i = 0; i < 4; i++) hq.bus.emit({ type: 'x', summary: `needs ${i}`, importance: 'needs_owner' });
    await n.flush();
    assert.equal(f.sent.length, 12); // 4 messages x 3 tries
    assert.deepEqual(alarms, ['alarm']);
  } finally {
    off();
    n.stop();
  }
});

test('Telegram alarms: sent with a link, at most one per item per window', async () => {
  const f = fakeFetch();
  const a = startAlarms(hq, { fetch: f.fn, telegramBase: 'http://tg.test' });
  try {
    hq.bus.emit({ type: 'x', summary: 'not an alarm', importance: 'needs_owner', item_id: 1 });
    hq.bus.emit({ type: 'box.down', summary: 'Disk is full', importance: 'alarm', item_id: 1 });
    hq.bus.emit({ type: 'box.down', summary: 'Disk is still full', importance: 'alarm', item_id: 1 });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].url, 'http://tg.test/bottg-token/sendMessage');
    assert.equal(f.sent[0].body.chat_id, '42');
    assert.equal(f.sent[0].body.text, 'HQ alarm: Disk is full\nhttps://hq.test/items/1');
  } finally {
    a.stop();
  }
});

test('dev mode (no owner token) lets this machine in, but not through a proxy', async () => {
  const devHq: Hq = { ...hq, secrets: { ...hq.secrets, ownerToken: null } };
  const dev = createServer(devHq, fakeEngine(devHq), { deskDir: join(dir, 'missing-desk') });
  await new Promise<void>(r => dev.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(dev.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(url + '/api/me')).status, 200);
    assert.equal((await fetch(url + '/api/me', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
    const page = await fetch(url + '/');
    assert.match(await page.text(), /npm run build/);
  } finally {
    dev.closeAllConnections();
    await new Promise<void>(r => dev.close(() => r()));
  }
});

// Last: it uses up this IP's login budget.
test('login is rate limited per address', async () => {
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await call('POST', '/api/login', { token: 'guess' }, {})).status;
  assert.equal(last, 429);
});

test('bad tokens on the exposed doors are held back per address; good callers and this machine are not', async () => {
  const srv = createServer(hq, fakeEngine(hq), { authFails: new AuthFailLimiter(3, 60_000) });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const post = async (path: string, token: string, from?: string): Promise<Response> => {
    const res = await fetch(url + path, {
      method: 'POST',
      headers: { ...json, Authorization: `Bearer ${token}`, ...(from ? { 'X-Forwarded-For': from } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    await res.text();
    return res;
  };
  try {
    // A good caller behind the same proxy is never counted, however busy.
    for (let i = 0; i < 6; i++) assert.equal((await post('/mcp', MUSE, '203.0.113.9')).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await post('/mcp', 'guess', '198.51.100.7')).status, 401);
    const held = await post('/api/bot/say', 'guess', '198.51.100.7');
    assert.equal(held.status, 429, 'the fourth bad try from that address waits');
    assert.ok(Number(held.headers.get('retry-after')) > 0);
    assert.equal((await post('/hooks/github', 'x', '198.51.100.7')).status, 429);
    assert.equal((await post('/mcp', MUSE, '203.0.113.9')).status, 200, 'other addresses carry on');
    // Calls made directly on this machine (the box's own teammates) are never held back.
    for (let i = 0; i < 5; i++) assert.equal((await post('/mcp', 'guess')).status, 401);
    assert.equal((await post('/mcp', MUSE)).status, 200);
  } finally {
    srv.closeAllConnections();
    await new Promise<void>(r => srv.close(() => r()));
  }
});

test('the failed-token limiter opens again when its window ends', () => {
  const l = new AuthFailLimiter(2, 1000);
  l.fail('a', 0); l.fail('a', 10);
  assert.equal(l.blocked('a', 20), 1);
  assert.equal(l.blocked('b', 20), 0);
  assert.equal(l.blocked('a', 1001), 0);
});

test('the desk is rebuilt before start only when its sources changed, and a failed build keeps the old one', () => {
  const desk = join(dir, 'prestart-desk');
  const status = join(dir, 'desk-build.json'); // where the box looks (its data_dir)
  mkdirSync(join(desk, 'src'), { recursive: true });
  mkdirSync(join(desk, 'dist'), { recursive: true });
  mkdirSync(join(desk, 'node_modules'), { recursive: true });
  writeFileSync(join(desk, 'package.json'), '{}');
  writeFileSync(join(desk, 'node_modules', '.package-lock.json'), '{}');
  writeFileSync(join(desk, 'src', 'App.tsx'), 'old');
  writeFileSync(join(desk, 'dist', 'index.html'), 'old desk');
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(desk, 'src', 'App.tsx'), past, past);
  utimesSync(join(desk, 'src'), past, past);
  utimesSync(join(desk, 'package.json'), past, past);
  const ran: string[] = [];
  const ok: Step = (cmd, args, cwd) => {
    ran.push(`${cmd.split('/').pop()} ${args[0]}`);
    if (args[0] === 'build') { mkdirSync(join(cwd, 'dist.next'), { recursive: true }); writeFileSync(join(cwd, 'dist.next', 'index.html'), 'new desk'); }
    return { ok: true, output: '' };
  };
  assert.equal(prepareDesk(desk, status, ok).built, false, 'nothing changed: no build');
  assert.deepEqual(ran, []);

  writeFileSync(join(desk, 'src', 'App.tsx'), 'changed by a merge');
  const broken: Step = (cmd, args) => (args[0] === '--noEmit' ? { ok: false, output: 'src/App.tsx(1,1): error TS1005' } : { ok: true, output: '' });
  const failed = prepareDesk(desk, status, broken);
  assert.equal(failed.ok, false);
  assert.equal(readFileSync(join(desk, 'dist', 'index.html'), 'utf8'), 'old desk', 'the old desk stays');
  assert.equal(readDeskBuild(status)!.ok, false);
  reportDeskBuild(hq);
  const ev = hq.store.listEvents({ limit: 20 }).find(e => e.type === 'desk.build_failed')!;
  assert.match(ev.summary, /error TS1005/);
  reportDeskBuild(hq);
  assert.equal(hq.store.listEvents({ limit: 50 }).filter(e => e.type === 'desk.build_failed').length, 1, 'said once');

  const built = prepareDesk(desk, status, ok);
  assert.equal(built.built, true);
  assert.match(built.reason, /desk\/src changed/);
  assert.deepEqual(ran, ['tsc --noEmit', 'vite build']);
  assert.equal(readFileSync(join(desk, 'dist', 'index.html'), 'utf8'), 'new desk');
  assert.equal(prepareDesk(desk, status, ok).built, false, 'current again');
});
