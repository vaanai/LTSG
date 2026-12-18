// Git and restart lifecycle against real temp repos and the practice teammate:
// a fresh data folder over a repo that already has old hq/* branches and
// worktrees, a merge into a main checkout the owner has dirtied, a branch the
// owner merged by hand, and a restart in the middle of a split or an auto-merge.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings, Secrets, TeammateConfig } from '../src/config.ts';
import { Store } from '../src/store/db.ts';
import { Bus } from '../src/engine/hq.ts';
import type { Hq } from '../src/engine/hq.ts';
import { Engine } from '../src/engine/engine.ts';
import type { Decision } from '../src/types.ts';

process.env.HQ_MOCK_DELAY_MS = '30';

let dir: string;
let hq: Hq;
let engine: Engine;
const repos: Record<string, string> = {};

const mock: TeammateConfig = {
  id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice',
  models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 4,
};

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' });

async function waitFor<T>(what: string, fn: () => T | null | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const openCard = (itemId: number, kind: Decision['kind']): Decision | undefined =>
  hq.store.listDecisions({ status: 'open', item_id: itemId }).find(d => d.kind === kind);
const state = (id: number): string => hq.store.getItem(id)!.state;

function makeRepo(name: string): string {
  const r = join(dir, name);
  execFileSync('git', ['init', '-q', '-b', 'main', r]);
  sh(r, 'config', 'user.name', 'Owner');
  sh(r, 'config', 'user.email', 'owner@example.com');
  writeFileSync(join(r, 'README.md'), `# ${name}\n`);
  sh(r, 'add', '.');
  sh(r, 'commit', '-q', '-m', 'init');
  repos[name] = r;
  return r;
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hq-life-'));
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(dir, 'data'),
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 3600,
    merge_card_timeout_minutes: 0,
    retry: { same_session_first: true, switch_vendor_after: 2, give_up_after: 3 },
    teammates: [mock],
  };
  const secrets: Secrets = {
    ownerToken: null, grokbotWebhookUrl: null, grokbotToken: null, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: null, mcpTokens: {},
  };

  // Left behind by an earlier data folder: an hq/1-… branch with someone's old commit…
  const one = makeRepo('one');
  sh(one, 'checkout', '-q', '-b', 'hq/1-add-hello');
  writeFileSync(join(one, 'OLD.txt'), 'old work\n');
  sh(one, 'add', '.');
  sh(one, 'commit', '-q', '-m', 'old work');
  sh(one, 'checkout', '-q', 'main');
  // …and a worktree still registered where item #2's would go, on another branch.
  const two = makeRepo('two');
  sh(two, 'worktree', 'add', '-q', '-b', 'hq/2-old', join(dir, 'data', 'worktrees', 'two', '2'), 'main');
  writeFileSync(join(dir, 'data', 'worktrees', 'two', '2', 'WIP.txt'), 'uncommitted old work\n');
  makeRepo('auto');
  // A project with a remote that someone else also pushes to.
  const bare = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const shared = makeRepo('shared');
  sh(shared, 'remote', 'add', 'origin', bare);
  sh(shared, 'push', '-q', 'origin', 'main');
  repos.bare = bare;

  const store = new Store(settings.data_dir);
  hq = { settings, secrets, store, bus: new Bus(store) };
  store.upsertProject({ id: 'one', name: 'One', repo_path: repos.one, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner' });
  store.upsertProject({ id: 'two', name: 'Two', repo_path: repos.two, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner' });
  store.upsertProject({ id: 'auto', name: 'Auto', repo_path: repos.auto, default_branch: 'main', checks: [], merge: 'auto' });
  store.upsertProject({ id: 'shared', name: 'Shared', repo_path: repos.shared, remote: 'origin', default_branch: 'main', checks: [], merge: 'owner' });
  engine = new Engine(hq, { tickMs: 200 });
  engine.start();
});

after(() => {
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('a fresh data folder never picks up an old hq/* branch or worktree', async () => {
  const a = engine.launch({ project_id: 'one', teammate: 'mock', body: 'add hello', title: 'add hello' });
  const b = engine.launch({ project_id: 'two', teammate: 'mock', body: 'second thing', title: 'second' });
  assert.equal(a.id, 1);
  assert.equal(b.id, 2);
  await waitFor('a ready', () => openCard(a.id, 'merge'));
  await waitFor('b ready', () => openCard(b.id, 'merge'));

  const ia = hq.store.getItem(a.id)!;
  assert.notEqual(ia.branch, 'hq/1-add-hello', 'the old branch is left alone');
  assert.doesNotMatch(engine.diff(a.id), /OLD\.txt/, 'nobody\'s old commit rides along');
  assert.match(engine.diff(a.id), /MOCK_NOTES\.md/);
  assert.equal(sh(repos.one, 'log', '-1', '--format=%s', 'hq/1-add-hello').trim(), 'old work');

  const ib = hq.store.getItem(b.id)!;
  assert.notEqual(ib.worktree, join(dir, 'data', 'worktrees', 'two', '2'), 'the old worktree is not reused');
  assert.match(engine.diff(b.id), /MOCK_NOTES\.md/);
  assert.equal(readFileSync(join(dir, 'data', 'worktrees', 'two', '2', 'WIP.txt'), 'utf8'), 'uncommitted old work\n', 'nor deleted');
});

test('a merge into a main checkout the owner has dirtied fails cleanly and asks again', async () => {
  const id = 2;
  const notes = join(repos.two, 'MOCK_NOTES.md');
  writeFileSync(notes, 'the owner\'s own unsaved notes\n');
  engine.answer(openCard(id, 'merge')!.id, 'merge', null, 'desk');
  await waitFor('merge failed', () => hq.store.listEvents({ item_id: id }).some(e => e.type === 'item.merge_failed'));
  const again = await waitFor('card back', () => openCard(id, 'merge'));
  assert.equal(state(id), 'review');
  assert.equal(readFileSync(notes, 'utf8'), 'the owner\'s own unsaved notes\n', 'his file is untouched');
  assert.equal(sh(repos.two, 'status', '--porcelain').trim(), '?? MOCK_NOTES.md');
  unlinkSync(notes);
  engine.answer(again.id, 'merge', null, 'desk');
  await waitFor('merged', () => state(id) === 'done');
});

test('a branch the owner merged by hand counts as merged, and undo still works', async () => {
  const id = 1;
  const it = hq.store.getItem(id)!;
  sh(repos.one, 'merge', '-q', '--no-ff', '-m', 'merged by hand', it.branch!);
  const byHand = sh(repos.one, 'rev-parse', 'HEAD').trim();
  engine.answer(openCard(id, 'merge')!.id, 'merge', null, 'desk');
  await waitFor('done', () => state(id) === 'done');
  assert.equal(hq.store.getItem(id)!.merge_sha, byHand);
  assert.equal(openCard(id, 'merge'), undefined, 'no card left asking for a merge that can only fail');
  engine.itemAction(id, 'undo');
  await waitFor('undone', () => state(id) === 'undone');
  assert.ok(!existsSync(join(repos.one, 'MOCK_NOTES.md')));
});

test('work pushed from elsewhere is kept: the box catches up before it merges, so its push lands', async () => {
  const item = engine.launch({ project_id: 'shared', teammate: 'mock', body: 'shared change', title: 'shared change' });
  const card = await waitFor('ready', () => openCard(item.id, 'merge'));
  // Meanwhile the owner pushes from his laptop.
  const laptop = join(dir, 'laptop');
  execFileSync('git', ['clone', '-q', repos.bare, laptop]);
  writeFileSync(join(laptop, 'LAPTOP.md'), 'from the laptop\n');
  sh(laptop, 'add', '.');
  sh(laptop, '-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'commit', '-q', '-m', 'laptop work');
  sh(laptop, 'push', '-q', 'origin', 'main');
  engine.answer(card.id, 'merge', null, 'desk');
  await waitFor('merged', () => state(item.id) === 'done');
  await waitFor('pushed', () => sh(repos.bare, 'log', '--format=%s', 'main').includes('Merge #'));
  assert.ok(!hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'push.failed'));
  assert.ok(existsSync(join(repos.shared, 'LAPTOP.md')), 'the laptop work is in the box\'s checkout');
  assert.match(sh(repos.bare, 'log', '--format=%s', 'main'), /laptop work/);
});

test('after a restart, a split item waits for its pieces and an interrupted auto-merge finishes', async () => {
  engine.stop();
  const { store } = hq;
  const pieces = [
    { title: 'piece one', teammate: 'mock', model: 'mock', effort: 'high', brief: 'one', done_when: '', risks: [] },
    { title: 'piece two', teammate: 'mock', model: 'mock', effort: 'high', brief: 'two', done_when: '', risks: [] },
  ];
  const parent = store.createItem({ project_id: 'auto', title: 'Two pieces', body: 'both', kind: 'research', state: 'running', teammate: 'mock', model: 'mock', effort: 'high', plan: { kind: 'research', summary: '', pieces } });
  for (const p of pieces) {
    store.createItem({ project_id: 'auto', parent_id: parent.id, title: p.title, body: `${p.brief} mock:question`, kind: 'research', state: 'queued', teammate: 'mock', model: 'mock', effort: 'high', plan: { kind: 'research', summary: '', pieces: [p] } });
  }
  // An auto-merge project's item that passed its checks; the box stopped before merging.
  sh(repos.auto, 'checkout', '-q', '-b', 'hq/x-green');
  writeFileSync(join(repos.auto, 'GREEN.md'), 'green\n');
  sh(repos.auto, 'add', '.');
  sh(repos.auto, 'commit', '-q', '-m', 'green work');
  sh(repos.auto, 'checkout', '-q', 'main');
  const green = store.createItem({ project_id: 'auto', title: 'Green', body: 'x', kind: 'change', state: 'review', teammate: 'mock', branch: 'hq/x-green', plan: { kind: 'change', summary: '', pieces: [pieces[0]] } });

  engine = new Engine(hq, { tickMs: 200 });
  engine.start();
  await waitFor('pieces done', () => state(parent.id) === 'done');
  assert.equal(store.listRuns({ item_id: parent.id, limit: 10 }).length, 0, 'the split item itself never runs');
  await waitFor('auto-merged', () => state(green.id) === 'done');
  assert.ok(existsSync(join(repos.auto, 'GREEN.md')));
  assert.equal(store.listDecisions({ item_id: green.id }).length, 0, 'no card for a project that merges on green');
});

test('retrying a split item retries its pieces that failed, not the whole ask as one run', async () => {
  const { store } = hq;
  const pieces = [
    { title: 'good piece', teammate: 'mock', model: 'mock', effort: 'high', brief: 'ok', done_when: '', risks: [] },
    { title: 'bad piece', teammate: 'mock', model: 'mock', effort: 'high', brief: 'bad', done_when: '', risks: [] },
  ];
  const parent = store.createItem({ project_id: 'auto', title: 'Split again', body: 'both', kind: 'research', state: 'failed', teammate: 'mock', model: 'mock', effort: 'high', plan: { kind: 'research', summary: '', pieces } });
  const kids = pieces.map(p => store.createItem({ project_id: 'auto', parent_id: parent.id, title: p.title, body: 'mock:question', kind: 'research', state: 'failed', teammate: 'mock', model: 'mock', effort: 'high', failures: 3, plan: { kind: 'research', summary: '', pieces: [p] } }));
  engine.itemAction(parent.id, 'retry');
  assert.equal(state(parent.id), 'running');
  await waitFor('pieces done', () => kids.every(k => state(k.id) === 'done'));
  await waitFor('parent done', () => state(parent.id) === 'done');
  assert.equal(store.listRuns({ item_id: parent.id, limit: 10 }).length, 0);
});

test('a split item with a failed piece is failed (his to look at), and done once that piece lands', async () => {
  const { store } = hq;
  const pieces = [
    { title: 'landed piece', teammate: 'mock', model: 'mock', effort: 'high', brief: 'ok', done_when: '', risks: [] },
    { title: 'failed piece', teammate: 'mock', model: 'mock', effort: 'high', brief: 'bad', done_when: '', risks: [] },
    { title: 'dropped piece', teammate: 'mock', model: 'mock', effort: 'high', brief: 'later', done_when: '', risks: [] },
  ];
  const parent = store.createItem({ project_id: 'auto', title: 'Three pieces', body: 'all', kind: 'research', state: 'running', teammate: 'mock', model: 'mock', effort: 'high', plan: { kind: 'research', summary: '', pieces } });
  const mk = (p: typeof pieces[number], st: string) => store.createItem({ project_id: 'auto', parent_id: parent.id, title: p.title, body: 'mock:question', kind: 'research', state: st as any, teammate: 'mock', model: 'mock', effort: 'high', failures: st === 'failed' ? 4 : 0, plan: { kind: 'research', summary: '', pieces: [p] } });
  mk(pieces[0], 'done');
  const bad = mk(pieces[1], 'failed');
  const dropped = mk(pieces[2], 'stuck');
  engine.itemAction(dropped.id, 'cancel');
  assert.equal(state(parent.id), 'failed', 'one piece done is not enough when another failed');
  assert.ok(hq.store.listEvents({ item_id: parent.id }).some(e => e.type === 'item.failed' && /1 of 3 pieces/.test(e.summary)));
  // He retries the failed piece on its own; when it lands, the parent is done (the cancelled one doesn't hold it back).
  engine.itemAction(bad.id, 'retry');
  await waitFor('piece done', () => state(bad.id) === 'done');
  await waitFor('parent done', () => state(parent.id) === 'done');
});
