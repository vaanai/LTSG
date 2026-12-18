// Scenario: the box dies hard (kill -9 of its whole process group, the way a
// crash or an OOM kill takes it) in the middle of a run, in the middle of the
// checks, and in the middle of a merge. The box runs as a real child process
// (node server/src/main.ts with its own settings, data dir and port) and is
// started again on the same data. Each time the item has to come back by
// itself: re-queued warm, finished, a merge card, merged once, with no run left
// "running" and no git lock or half-done merge left in the repo.
//
// Only the practice teammate is switched on, and a `claude` that exits 1 is
// first on PATH for the box and everything it starts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, chmodSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { Client, OWNER, guardPath, makeRepo, sh, waitFor, freePort, tempDir, cleanup } from './helpers/scenario.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

let dir: string;
let repo: string;      // where most work lands
let crashRepo: string; // where a merge gets killed half-way (kept apart: that one is left dirty)
let settingsPath: string;
let dataDir: string;
let box: { child: ChildProcess; client: Client; out: string[] } | null = null;
const DUET_TOKEN = 'scn-restart-duet';

// The box reads its settings at each start, so a test can change them between starts.
function writeSettings(over: Record<string, unknown> = {}): void {
  writeFileSync(settingsPath, JSON.stringify({
    owner_name: 'Test',
    host: '127.0.0.1',
    public_url: 'https://hq.test',
    data_dir: dataDir,
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 0,
    merge_card_timeout_minutes: 0,
    grokbot: { enabled: false, min_importance: 'notable' },
    alarm: { telegram: false, heartbeat_minutes: 10 },
    github: { enabled: false, bot_login: '', label: 'hq', repos: {} },
    teammates: [
      { id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice', models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 4 },
      { id: 'duet', name: 'Duet', adapter: 'pull', enabled: true, vendor: 'anthropic', good_at: 'research', models: ['opus'], default_model: 'opus', default_effort: 'high', max_parallel: 2 },
    ],
    projects: [
      // SCN_CHECK_SLEEP makes the checks slow enough to kill the box inside them.
      { id: 'demo', name: 'Demo', repo_path: repo, default_branch: 'main', merge: 'owner', checks: ['sleep "${SCN_CHECK_SLEEP:-0}" && test -f MOCK_NOTES.md'], brief: 'Practice.' },
      { id: 'crash', name: 'Crash', repo_path: crashRepo, default_branch: 'main', merge: 'owner', checks: ['test -f MOCK_NOTES.md'], brief: 'Practice.' },
    ],
    ...over,
  }, null, 2));
}

before(() => {
  dir = tempDir('hq-scn-restart-');
  guardPath(dir);
  ({ repo } = makeRepo(dir, 'repo', { union: true }));
  ({ repo: crashRepo } = makeRepo(dir, 'crash', { union: true }));
  // A merge that takes as long as SCN_MERGE_SLEEP says, so the box can be killed inside it.
  // git has already put the merged files in the main checkout when this hook runs.
  const hook = join(crashRepo, '.git', 'hooks', 'pre-merge-commit');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$SCN_MERGE_MARK" ] && touch "$SCN_MERGE_MARK"\nsleep "${SCN_MERGE_SLEEP:-0}"\n');
  chmodSync(hook, 0o755);
  dataDir = join(dir, 'data');
  settingsPath = join(dir, 'hq.settings.json');
  writeSettings();
});

after(async () => {
  if (box) await killBox();
  cleanup(dir);
});

async function startBox(env: Record<string, string>): Promise<void> {
  await killBox(); // a test that failed half-way leaves no box behind
  const port = await freePort();
  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG,
    HQ_SETTINGS: settingsPath, HQ_PORT: String(port), HQ_OWNER_TOKEN: OWNER, HQ_MCP_TOKEN_DUET: DUET_TOKEN,
    // Set to empty so nothing from a .env next to the box fills them in.
    GROKBOT_WEBHOOK_URL: '', GROKBOT_TOKEN: '', GROK_API_KEY: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', GITHUB_TOKEN: '', GITHUB_WEBHOOK_SECRET: '',
    HQ_MOCK_DELAY_MS: '200', ...env,
  };
  // Its own process group, so kill -9 takes everything the box started with it (git, hooks).
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server', 'src', 'main.ts')], {
    cwd: ROOT, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out: string[] = [];
  child.stdout!.on('data', c => out.push(String(c)));
  child.stderr!.on('data', c => out.push(String(c)));
  const client = new Client(`http://127.0.0.1:${port}`);
  box = { child, client, out };
  try {
    await waitFor('the box to answer /health', async () => (await fetch(`${client.base}/health`)).ok, 15_000, 50);
  } catch (err) {
    throw new Error(`${(err as Error).message}\n${out.join('').slice(-3000)}`);
  }
}

async function killBox(): Promise<void> {
  if (!box) return;
  const { child } = box;
  box = null;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>(r => child.once('exit', () => r()));
  try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
  await gone;
}

function c(): Client { assert.ok(box, 'the box is running'); return box.client; }

// Nothing git-shaped left half-done in the main checkout or any worktree.
function assertGitClean(r = repo): void {
  const gitDir = join(r, '.git');
  assert.ok(!existsSync(join(gitDir, 'index.lock')), 'no index.lock in the main checkout');
  assert.ok(!existsSync(join(gitDir, 'MERGE_HEAD')), 'no half-done merge in the main checkout');
  const wts = join(gitDir, 'worktrees');
  if (existsSync(wts)) {
    for (const w of readdirSync(wts)) {
      assert.ok(!existsSync(join(wts, w, 'index.lock')), `no index.lock in worktree ${w}`);
      assert.ok(!existsSync(join(wts, w, 'locked')), `worktree ${w} isn't locked`);
    }
  }
  assert.doesNotMatch(sh(r, 'worktree', 'list', '--porcelain'), /^locked/m);
  assert.equal(sh(r, 'status', '--porcelain', '--untracked-files=no').trim(), '', 'the main checkout has no uncommitted changes');
}

async function noRunsLeftRunning(): Promise<void> {
  const runs = (await c().ok('GET', '/api/runs?limit=200')).runs as any[];
  assert.deepEqual(runs.filter(r => r.status === 'running' || r.status === 'starting').map(r => r.id), [], 'no run is left running');
}

async function mergeUntilDone(id: number, ms = 20_000): Promise<number> {
  let answers = 0;
  const merged = waitFor(`#${id} merged`, async () => {
    const it = await c().item(id);
    if (it.item.state === 'done') return true;
    const card = it.decisions?.find((d: any) => d.kind === 'merge' && d.status === 'open') ?? await c().openCard(id, 'merge');
    if (card) { const r = await c().post(`/api/decisions/${card.id}/answer`, { key: 'merge' }); if (r.status === 200) answers++; }
    return false;
  }, ms, 100);
  try { await merged; } catch (err) {
    const events = (await c().ok('GET', `/api/events?item_id=${id}&limit=50`)).events as any[];
    const why = events.filter(e => /merge_failed|merge_conflict|box.problem/.test(e.type)).map(e => e.summary).slice(0, 3).join(' | ');
    throw new Error(`${(err as Error).message} after ${answers} answer(s): ${why}`);
  }
  return answers;
}

function mergesOf(id: number, r = repo): string[] {
  return sh(r, 'log', '--merges', '--format=%s', 'main').split('\n').filter(s => s.startsWith(`Merge #${id}:`));
}

test('killed mid-run: the item picks up warm in the same session, finishes and merges once', async () => {
  await startBox({ HQ_MOCK_DELAY_MS: '6000' });
  const id = await c().launch({ project_id: 'demo', title: 'Survive a crash mid-run', body: 'add a note' });
  const first = await waitFor('the run to be under way', async () => {
    const d = await c().item(id);
    const r = d.runs.find((x: any) => x.role === 'builder' && x.status === 'running' && x.session_id);
    return d.item.state === 'running' && r ? r : null;
  });
  await killBox();

  await startBox({ HQ_MOCK_DELAY_MS: '150' });
  const card = await c().waitCard(id, 'merge', 20_000);
  assert.ok(card);
  const d = await c().item(id);
  const runs = (d.runs as any[]).filter(r => r.role !== 'planner' && r.role !== 'reviewer').sort((a, b) => a.id - b.id);
  assert.equal(runs.length, 2, 'one run before the crash, one after');
  assert.equal(runs[0].id, first.id);
  assert.equal(runs[0].status, 'failed');
  assert.match(runs[0].error ?? '', /box restarted/);
  assert.equal(runs[1].status, 'succeeded');
  assert.equal(runs[1].resume_of, first.id, 'continued the same session (warm)');
  assert.equal(runs[1].session_id, first.session_id);
  const events = (await c().ok('GET', `/api/events?item_id=${id}&limit=200`)).events as any[];
  assert.ok(events.some(e => e.type === 'item.requeued' && /restarted/.test(e.summary)), 'the timeline says it picked up again');
  await noRunsLeftRunning();

  assert.equal(await mergeUntilDone(id), 1);
  assert.equal(mergesOf(id).length, 1, 'merged exactly once');
  await waitFor('worktree removed', async () => !(await c().item(id)).item.worktree);
  assertGitClean();
  await killBox();
});

test('killed during the checks: the checks run again on the same work, no new build run', async () => {
  await startBox({ SCN_CHECK_SLEEP: '30' });
  const id = await c().launch({ project_id: 'demo', title: 'Survive a crash in checks', body: 'add a note' });
  await c().waitState(id, 'checking');
  await new Promise(r => setTimeout(r, 200)); // the check's sleep is under way
  await killBox();

  await startBox({ SCN_CHECK_SLEEP: '0' });
  await c().waitCard(id, 'merge', 20_000);
  const d = await c().item(id);
  const builds = (d.runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry');
  assert.equal(builds.length, 1, 'the work itself was not redone');
  assert.equal(builds[0].status, 'succeeded');
  assert.ok((d.notes as any[]).some(n => n.kind === 'check' && /passed/.test(n.body)), 'the checks passed after the restart');
  assert.equal(d.item.failures, 0, 'the crash is not counted as a failed try');
  await noRunsLeftRunning();
  assert.equal(await mergeUntilDone(id), 1);
  assert.equal(mergesOf(id).length, 1);
  assertGitClean();
  await killBox();
});

let bestOfTwo = 0;
test('killed while two attempts run: the work comes back and merges once', async () => {
  await startBox({ HQ_MOCK_DELAY_MS: '6000' });
  const id = await c().launch({ project_id: 'demo', title: 'Two tries then a crash', body: 'add a note', attempts: 2 });
  bestOfTwo = id;
  await waitFor('both attempts under way', async () =>
    (await c().item(id)).runs.filter((r: any) => r.role === 'builder' && r.status === 'running' && r.session_id).length === 2);
  await killBox();

  await startBox({ HQ_MOCK_DELAY_MS: '150' });
  await c().waitCard(id, 'merge', 20_000);
  await noRunsLeftRunning();
  assert.equal(await mergeUntilDone(id), 1);
  assert.equal(mergesOf(id).length, 1);
  await waitFor('worktree removed', async () => !(await c().item(id)).item.worktree);
  await killBox();
});

// Found by this scenario: while attempts run, the item has no worktree of its own
// (the members' -a1/-a2 worktrees live only in the engine's memory). After a
// restart, recover() sees a lost group and starts the item fresh on a new branch
// and worktree, and nothing removes the attempts' worktrees and branches.
test('killed while two attempts run: no attempt worktree or branch is left over', {
  todo: 'a best-of-N group lost in a restart leaves its -aN worktrees and branches behind for good (engine.ts recover)',
}, async () => {
  assert.ok(bestOfTwo, 'runs after the test above');
  const worktrees = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
  assert.deepEqual(worktrees.filter(w => w.includes(`/worktrees/demo/${bestOfTwo}-`)), [], 'no attempt worktree is left on disk');
  const branches = sh(repo, 'branch', '--list', `hq/${bestOfTwo}-*`).split('\n').map(b => b.replace(/^[*+ ]+/, '').trim()).filter(Boolean);
  assert.deepEqual(branches.filter(b => /-a\d+$/.test(b)), [], 'no attempt branch is left');
});

test('a plan card whose timer ran out while the box was down goes ahead when it comes back', async () => {
  writeSettings({ plan_autostart_seconds: 1 });
  try {
    await startBox({});
    const id = (await c().ok('POST', '/api/ask', { text: 'Add a timed note', project_id: 'demo' })).item.id as number;
    const plan = await c().waitCard(id, 'plan');
    assert.ok(plan.timeout_at, 'a reversible plan starts by itself');
    await killBox();
    const wait = Date.parse(plan.timeout_at) - Date.now() + 300;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));

    await startBox({});
    await c().waitCard(id, 'merge', 20_000);
    const decided = (await c().ok('GET', `/api/decisions?item_id=${id}`)).decisions.find((d: any) => d.kind === 'plan');
    assert.equal(decided.status, 'answered');
    assert.equal(decided.answered_via, 'timer');
    assert.equal(await mergeUntilDone(id), 1);
    await killBox();
  } finally {
    writeSettings();
  }
});

test('a Duet claim survives a crash: the item stays Duet\'s and its handoff lands', async () => {
  await startBox({});
  const id = await c().launch({ project_id: 'demo', teammate: 'duet', model: 'opus', effort: 'high', title: 'Talk to testers', body: 'Ask how it feels', kind: 'research' });
  const claimed = await c().tool(DUET_TOKEN, 'claim', { item_id: id });
  assert.equal(claimed.state, 'running');
  await killBox();

  await startBox({});
  const d = await c().item(id);
  assert.equal(d.item.state, 'running', 'still Duet\'s');
  const pull = (d.runs as any[]).filter(r => r.adapter === 'pull');
  assert.equal(pull.length, 1);
  assert.equal(pull[0].status, 'running', 'a pull teammate\'s claim isn\'t a run the box lost');
  assert.deepEqual(await c().tool(DUET_TOKEN, 'next_work', {}), [], 'not offered again');
  await c().tool(DUET_TOKEN, 'handoff', { item_id: id, did: 'Talked to five testers.', evidence: 'notes', not_done: 'nothing', unsure: 'nothing', next: 'nothing', review_wanted: false });
  await c().waitState(id, 'done');
  assert.match((await c().item(id)).item.result, /five testers/);
  await killBox();
});

// Found by this scenario: git has already written the merged files into the main
// checkout (staged) when it runs the pre-merge-commit hook, and nothing has been
// committed yet. Killed there, the box comes back to a main checkout with the
// merge's changes staged and no MERGE_HEAD; every later `git merge` refuses
// ("Your local changes ... would be overwritten"), so the merge card comes back
// forever with that error. Needs a decision in git.ts merge(): recognise its own
// interrupted merge (e.g. the staged tree equals `git merge-tree` of HEAD and the
// branch) and reset it, rather than touching changes someone else made by hand.
test('killed inside a merge: no half-done merge is left behind and the item merges exactly once', {
  todo: 'a merge killed in its commit step leaves its changes staged in the main checkout; every later merge fails (git.ts merge)',
}, async () => {
  const mark = join(dir, `merge-mark-${Date.now()}`);
  await startBox({ SCN_MERGE_SLEEP: '30', SCN_MERGE_MARK: mark });
  const id = await c().launch({ project_id: 'crash', title: 'Survive a crash mid-merge', body: 'add a note' });
  const card = await c().waitCard(id, 'merge', 20_000);
  const headBefore = sh(crashRepo, 'rev-parse', 'main').trim();
  await c().answer(card.id, 'merge');
  // git is now sitting in the pre-merge-commit hook, the merged files already in the checkout.
  await waitFor('git to be inside the merge', () => existsSync(mark), 10_000);
  await killBox();
  assert.equal(sh(crashRepo, 'rev-parse', 'main').trim(), headBefore, 'the merge never committed');

  await startBox({ SCN_MERGE_SLEEP: '0' });
  const answers = await mergeUntilDone(id, 6000);
  assert.ok(answers >= 1, 'the box asked again rather than leaving it in review with nothing to press');
  const it = (await c().item(id)).item;
  assert.equal(sh(crashRepo, 'rev-parse', 'main').trim(), it.merge_sha);
  assert.equal(mergesOf(id, crashRepo).length, 1, 'merged exactly once');
  await noRunsLeftRunning();
  assertGitClean(crashRepo);
  await killBox();
});
