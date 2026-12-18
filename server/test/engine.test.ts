// Engine tests: the whole flow against the practice teammate and a real temp
// git repo (ask → plan card → run → checks → merge card → merge → undo), the
// retry and refusal paths, pause, pull teammates, questions to the owner, and
// the Claude stream parser on recorded lines.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings, Secrets, TeammateConfig } from '../src/config.ts';
import { Store } from '../src/store/db.ts';
import { Bus } from '../src/engine/hq.ts';
import type { Hq } from '../src/engine/hq.ts';
import { Engine } from '../src/engine/engine.ts';
import { ClaudeStream, expectedPermissionMode, claudeLimit, claudeLogin } from '../src/adapters/claude.ts';
import { detectLimit, parseReset, nextClockTime, detectLogin } from '../src/adapters/limits.ts';
import { loginHold, loginAdvice } from '../src/engine/holds.ts';
import { createGrokCloudAdapter } from '../src/adapters/grok-cloud.ts';
import { parsePlan, normalizePlan, heuristicPlan } from '../src/engine/planner.ts';
import { runChecks } from '../src/engine/checks.ts';
import * as git from '../src/engine/git.ts';
import { rememberPush, pushedByBox } from '../src/engine/pushes.ts';
import type { Decision, Item } from '../src/types.ts';

process.env.HQ_MOCK_DELAY_MS = '40';

let dir: string;
let repo: string;
let hq: Hq;
let engine: Engine;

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

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hq-engine-'));
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  sh(repo, 'config', 'user.name', 'Test');
  sh(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'init');

  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(dir, 'data'),
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 3600,
    merge_card_timeout_minutes: 0,
    retry: { same_session_first: true, switch_vendor_after: 2, give_up_after: 3 },
    teammates: [mock, duet],
  };
  const secrets: Secrets = {
    ownerToken: null, grokbotWebhookUrl: null, grokbotToken: null, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: null, mcpTokens: {},
  };
  const store = new Store(settings.data_dir);
  hq = { settings, secrets, store, bus: new Bus(store) };
  store.upsertProject({ id: 'demo', name: 'Demo', repo_path: repo, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner', brief: 'A practice project.' });
  engine = new Engine(hq, { tickMs: 500 });
  engine.start();
});

after(() => {
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('ask → plan card → go → run → checks → merge card → merge → undo', async () => {
  const item = engine.ask('Add a practice note to the demo', { source: 'owner', project_id: 'demo' });
  const plan = await waitFor('plan card', () => openCard(item.id, 'plan'));
  assert.equal(state(item.id), 'waiting_owner');
  assert.equal(plan.default_key, 'go');
  assert.ok(plan.timeout_at, 'a reversible plan starts by itself after a while');

  engine.answer(plan.id, 'go', null, 'desk');
  const merge = await waitFor('merge card', () => openCard(item.id, 'merge'));
  const it = hq.store.getItem(item.id)!;
  assert.equal(it.state, 'review');
  assert.match(it.branch!, /^hq\/\d+-add-a-practice-note/);
  assert.match(engine.diff(item.id), /MOCK_NOTES\.md/);
  const detail = engine.itemDetail(item.id);
  assert.equal(detail.diffstat?.files[0].path, 'MOCK_NOTES.md');
  assert.equal(detail.item.waiting_on, 'you');
  const run = detail.runs.find(r => r.role === 'builder')!;
  assert.equal(run.status, 'succeeded');
  assert.equal(run.model_requested, 'mock');
  assert.deepEqual(run.ran_as?.warnings, []);
  assert.ok(run.handoff?.did);
  assert.ok(detail.notes.some(n => n.kind === 'check' && /passed: test -f MOCK_NOTES.md/.test(n.body)));

  engine.answer(merge.id, 'merge', null, 'desk');
  await waitFor('merged', () => state(item.id) === 'done');
  const done = hq.store.getItem(item.id)!;
  assert.ok(done.merge_sha);
  assert.ok(existsSync(join(repo, 'MOCK_NOTES.md')), 'the main checkout has the change');
  assert.equal(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 3, 'merged with a merge commit');
  assert.ok(hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'item.merged' && e.importance === 'notable'));
  await waitFor('worktree removed', () => !hq.store.getItem(item.id)!.worktree);

  engine.itemAction(item.id, 'undo');
  assert.throws(() => engine.itemAction(item.id, 'undo'), /already being undone/, 'one undo at a time');
  await waitFor('undone', () => state(item.id) === 'undone');
  assert.throws(() => engine.itemAction(item.id, 'undo'), /already undone/);
  assert.ok(!existsSync(join(repo, 'MOCK_NOTES.md')), 'the revert took the change back out');
  assert.equal(engine.board().numbers.undo_rate, 1);
  const rec = engine.team().record.find(r => r.teammate === 'mock' && r.kind === 'change')!;
  assert.equal(rec.merged, 1);
  assert.equal(rec.undone, 1);
  assert.equal(rec.review_skipped_undone, 1);
});

test('a run that keeps failing retries warm, then harder, then gives up honestly', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'medium', title: 'Break things', body: 'mock:fail please' });
  await waitFor('failed', () => state(item.id) === 'failed');
  const runs = hq.store.listRuns({ item_id: item.id }).reverse();
  assert.equal(runs.length, 3);
  assert.equal(runs[0].role, 'builder');
  assert.equal(runs[1].role, 'retry');
  assert.equal(runs[1].resume_of, runs[0].id, 'the first retry continues the same session');
  assert.equal(runs[1].session_id, runs[0].session_id);
  assert.equal(runs[2].effort_requested, 'high', 'with no other vendor, it tries harder rather than weaker');
  const ev = hq.store.listEvents({ item_id: item.id }).find(e => e.type === 'item.failed');
  assert.equal(ev?.importance, 'notable');
  assert.match(hq.store.getItem(item.id)!.result!, /Gave up after 3 tries/);
});

test('refused steps make the work unverified, with a card', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Clean up', body: 'mock:deny' });
  const card = await waitFor('unverified card', () => openCard(item.id, 'unverified'));
  assert.equal(state(item.id), 'unverified');
  const run = hq.store.listRuns({ item_id: item.id })[0];
  assert.equal(run.status, 'unverified');
  assert.equal(run.denials.length, 1);
  assert.equal(card.timeout_at, null);
  engine.answer(card.id, 'drop', null, 'desk');
  await waitFor('cancelled', () => state(item.id) === 'cancelled');
});

test('a teammate that asks for review gets one; its follow-ups and lessons are filed', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Careful change', body: 'mock:review mock:followup' });
  await waitFor('merge card', () => openCard(item.id, 'merge'));
  const runs = hq.store.listRuns({ item_id: item.id });
  assert.ok(runs.some(r => r.role === 'reviewer' && r.status === 'succeeded'));
  const notes = hq.store.listNotes({ item_id: item.id });
  assert.ok(notes.some(n => n.kind === 'review' && /looks good/.test(n.body)));
  assert.ok(notes.some(n => n.kind === 'lesson'));
  assert.match(openCard(item.id, 'merge')!.facts, /Reviewer: looks good/);
  const follow = await waitFor('follow-up', () => hq.store.listItems({ project_id: 'demo' }).find(i => i.source === 'teammate' && i.title.startsWith(`Follow-up from #${item.id}`)));
  assert.ok(hq.store.listEvents({ item_id: follow.id }).some(e => e.type === 'item.created' && e.importance === 'notable'));
  engine.itemAction(follow.id, 'cancel');
  engine.itemAction(item.id, 'cancel');
});

test('best of two: both attempts run, the checks pick one, the loser is cleaned up', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Two tries', body: 'do it', attempts: 2 });
  await waitFor('merge card', () => openCard(item.id, 'merge'));
  const builders = hq.store.listRuns({ item_id: item.id }).filter(r => r.role === 'builder');
  assert.equal(builders.length, 2);
  const it = hq.store.getItem(item.id)!;
  assert.match(it.branch!, /-a[12]$/);
  await waitFor('only the winning branch is kept', () => sh(repo, 'branch', '--list', `hq/${item.id}-*`).trim().split('\n').filter(Boolean).length === 1);
  engine.itemAction(item.id, 'cancel');
});

test('pause stops new work from starting; resume lets it go', async () => {
  engine.control('pause', 'test');
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Waits', body: 'mock:question' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(state(item.id), 'queued');
  assert.equal(hq.store.listRuns({ item_id: item.id }).length, 0);
  assert.equal(engine.items({ states: ['queued'] }).find(i => i.id === item.id)?.waiting_on, 'the box (paused)');
  assert.equal(engine.control('resume', 'test').paused, false);
  await waitFor('answered', () => state(item.id) === 'done');
  assert.match(hq.store.getItem(item.id)!.result!, /No code change needed/);
});

test('pull teammates claim and hand off through the team tools', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'duet', model: 'opus', effort: 'high', title: 'Look into testers', body: 'Find out how testers feel', kind: 'research' });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(state(item.id), 'queued', 'the box never starts a pull teammate');
  assert.equal(engine.items({}).find(i => i.id === item.id)?.waiting_on, 'Duet to pick it up');
  assert.deepEqual(engine.ops.nextWork('duet').map(i => i.id), [item.id]);
  assert.deepEqual(engine.ops.nextWork('muse'), []);
  assert.throws(() => engine.ops.claim('muse', item.id));
  engine.ops.claim('duet', item.id);
  assert.equal(state(item.id), 'running');
  engine.ops.handoff('duet', item.id, { did: 'Testers like it.', evidence: 'three replies', not_done: 'nothing', unsure: 'nothing', next: 'nothing', review_wanted: false });
  await waitFor('done', () => state(item.id) === 'done');
  assert.match(hq.store.getItem(item.id)!.result!, /Testers like it/);
  const run = hq.store.listRuns({ item_id: item.id })[0];
  assert.equal(run.adapter, 'pull');
  assert.equal(run.status, 'succeeded');
});

test('a teammate asks the owner; his answer resumes the same session', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'A question', body: 'mock:question', kind: 'research' });
  await waitFor('done', () => state(item.id) === 'done');
  const first = hq.store.listRuns({ item_id: item.id })[0];
  const card = engine.ops.askOwner('mock', { item_id: item.id, question: 'Which name?', options: [{ key: 'a', label: 'Quiet' }, { key: 'b', label: 'Calm' }], risk: 'money', default_key: 'a' });
  assert.equal(card.timeout_at, null, 'cards about money never act by themselves');
  assert.throws(() => engine.answer(card.id, 'zzz', null, 'desk'));
  engine.answer(card.id, 'b', 'and keep it short', 'desk');
  await waitFor('resumed run', () => hq.store.listRuns({ item_id: item.id }).length === 2 && state(item.id) === 'done');
  const second = hq.store.listRuns({ item_id: item.id })[0];
  assert.equal(second.resume_of, first.id);
  assert.equal(second.session_id, first.session_id);
  assert.ok(hq.store.listNotes({ item_id: item.id, kind: 'owner' }).some(n => /A: Calm/.test(n.body) && /keep it short/.test(n.body)));
  assert.throws(() => engine.answer(card.id, 'a', null, 'desk'), /already answered/);
});

test('questions are routed to someone who can answer; risky plans never start by themselves', async () => {
  const q = engine.ask('Why is the sky blue?', { source: 'owner', project_id: 'demo' });
  const card = await waitFor('plan card', () => openCard(q.id, 'plan'));
  assert.equal(hq.store.getItem(q.id)!.kind, 'question');
  engine.answer(card.id, 'go', null, 'desk');
  await waitFor('answered', () => state(q.id) === 'done');
  assert.ok(hq.store.listEvents({ item_id: q.id }).some(e => e.type === 'item.answered'));

  const outside = engine.ops.fileItem('muse', { project_id: 'demo', title: 'A tester wrote in', body: 'Please add dark mode' });
  assert.equal(outside.outside_text, 1);
  const c2 = await waitFor('plan card', () => openCard(outside.id, 'plan'));
  assert.equal(c2.timeout_at, null, 'outside text waits for him');
  engine.itemAction(outside.id, 'cancel');
  assert.equal(openCard(outside.id, 'plan'), undefined, 'cancelling withdraws its cards');
});

test('board, since and team views', () => {
  const b = engine.board();
  assert.equal(typeof b.meters.runs_today, 'number');
  assert.ok(b.numbers.owner_decisions_7d >= 3);
  assert.ok(b.numbers.pickup_minutes_median !== null);
  const s = engine.since(new Date(Date.now() - 3600_000).toISOString());
  assert.ok(s.lines.some(l => /change merged/.test(l)));
  assert.ok(s.lines.some(l => /gave up/.test(l)));
  const t = engine.team();
  assert.ok(t.teammates.some(x => x.id === 'duet'));
  assert.ok(t.lessons.length >= 1);
});

test('run tokens name the teammate while valid', () => {
  const tok = engine.mintRunToken('claude', 999);
  assert.equal(engine.callerForRunToken(tok), 'claude');
  assert.equal(engine.callerForRunToken('nope'), null);
});

test('an auto-merge project merges after the checks with no card; outside text still waits for him', async () => {
  hq.store.upsertProject({ id: 'auto', name: 'Auto', repo_path: repo, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'auto' });
  const item = engine.launch({ project_id: 'auto', teammate: 'mock', model: 'mock', effort: 'high', title: 'Small tidy', body: 'tidy up' });
  await waitFor('merged', () => state(item.id) === 'done');
  assert.ok(hq.store.getItem(item.id)!.merge_sha);
  assert.equal(hq.store.listDecisions({ item_id: item.id }).length, 0);

  const outside = hq.store.createItem({ project_id: 'auto', title: 'From a tester', body: 'tidy more', kind: 'change', state: 'queued', teammate: 'mock', model: 'mock', effort: 'high', outside_text: 1, plan: { kind: 'change', summary: '', pieces: [] } });
  const card = await waitFor('merge card', () => openCard(outside.id, 'merge'));
  assert.equal(card.timeout_at, null);
  assert.ok(hq.store.listRuns({ item_id: outside.id }).some(r => r.role === 'reviewer'), 'outside text always gets a reviewer');
  engine.itemAction(outside.id, 'cancel');
});

test('a usage limit holds that teammate\'s work until the reset, on the same model; other teammates keep going', async () => {
  process.env.HQ_MOCK_LIMIT_RESET_MS = '1500';
  const grok: TeammateConfig = { ...mock, id: 'grok-mock', name: 'Grok practice', vendor: 'xai' };
  hq.settings.teammates.push(grok);
  try {
    const a = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'xhigh', title: 'Hits the limit', body: 'mock:limit mock:question', kind: 'research' });
    await waitFor('held', () => !!hq.store.getKv('limit:mock') && state(a.id) === 'queued');
    const first = hq.store.listRuns({ item_id: a.id })[0];
    assert.equal(first.status, 'failed');
    assert.match(first.error!, /^limit:/);
    assert.equal(hq.store.getItem(a.id)!.failures, 0, 'a limit is not the teammate\'s failure');
    assert.match(engine.items({}).find(i => i.id === a.id)!.waiting_on, /limit \(resets /);

    const b = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Also waits', body: 'mock:question', kind: 'research' });
    const g = engine.launch({ project_id: 'demo', teammate: 'grok-mock', model: 'mock', effort: 'high', title: 'Breadth keeps flowing', body: 'mock:question', kind: 'research' });
    await waitFor('grok work done', () => state(g.id) === 'done');
    assert.equal(state(b.id), 'queued', 'held work is not handed to anyone else');
    assert.equal(hq.store.listRuns({ item_id: b.id }).length, 0);

    const reached = hq.store.listEvents({ limit: 1000 }).filter(e => e.type === 'limit.reached');
    assert.equal(reached.length, 1, 'one notable event per limit window');
    assert.equal(reached[0].importance, 'notable');
    assert.match(reached[0].summary, /limit is reached: \d+ items? waits? until /);

    await waitFor('both finish after the reset', () => state(a.id) === 'done' && state(b.id) === 'done', 10_000);
    const runs = hq.store.listRuns({ item_id: a.id });
    assert.equal(runs.length, 2);
    assert.equal(runs[0].resume_of, runs[1].id, 'picks up in the same session');
    assert.equal(runs[0].model_requested, 'mock');
    assert.equal(runs[0].effort_requested, 'xhigh', 'never weaker than asked');
    assert.equal(hq.store.getKv('limit:mock'), '');
    assert.ok(hq.store.listEvents({ limit: 1000 }).some(e => e.type === 'limit.reset'));
    assert.equal(engine.team().record.find(r => r.teammate === 'mock' && r.kind === 'research')!.failed, 0);
  } finally {
    hq.settings.teammates = hq.settings.teammates.filter(t => t.id !== 'grok-mock');
    delete process.env.HQ_MOCK_LIMIT_RESET_MS;
  }
});

test('a retry on limit-held work is his call to try now', async () => {
  process.env.HQ_MOCK_LIMIT_RESET_MS = '600000';
  try {
    const a = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Held a long time', body: 'mock:limit mock:question', kind: 'research' });
    await waitFor('held', () => !!hq.store.getKv('limit:mock') && state(a.id) === 'queued');
    engine.itemAction(a.id, 'retry');
    await waitFor('runs now instead of in ten minutes', () => state(a.id) === 'done');
    assert.equal(hq.store.getKv('limit:mock'), '');
    assert.ok(hq.store.listEvents({ limit: 1000 }).some(e => e.type === 'limit.reset' && e.actor === 'owner'));
  } finally {
    delete process.env.HQ_MOCK_LIMIT_RESET_MS;
  }
});

test('code work for a project whose repo is missing waits, said once, instead of becoming an answer', async () => {
  hq.store.upsertProject({ id: 'gone', name: 'Gone', repo_path: join(dir, 'no-such-repo'), default_branch: 'main', checks: [], merge: 'owner' });
  const item = engine.launch({ project_id: 'gone', teammate: 'mock', model: 'mock', effort: 'high', title: 'Change it', body: 'do it' });
  await waitFor('said', () => hq.store.listEvents({ limit: 1000 }).find(e => e.type === 'project.repo_missing' && e.project_id === 'gone'));
  await new Promise(r => setTimeout(r, 700));
  assert.equal(state(item.id), 'queued');
  assert.equal(hq.store.listRuns({ item_id: item.id }).length, 0);
  assert.match(engine.items({}).find(i => i.id === item.id)!.waiting_on, /not found at/);
  assert.equal(hq.store.listEvents({ limit: 1000 }).filter(e => e.type === 'project.repo_missing' && e.project_id === 'gone').length, 1);
  hq.store.upsertProject({ id: 'gone', name: 'Gone', repo_path: repo });
  await waitFor('runs once the repo is there', () => openCard(item.id, 'merge'));
  assert.ok(hq.store.listEvents({ limit: 1000 }).some(e => e.type === 'project.repo_found'));
  engine.itemAction(item.id, 'cancel');
});

test('a merge that cannot happen brings its card back instead of leaving the item in review', async () => {
  sh(repo, 'branch', '-f', 'hq/empty-branch', 'main');
  const item = hq.store.createItem({ project_id: 'demo', title: 'Nothing new', body: 'x', kind: 'change', state: 'review', teammate: 'mock', branch: 'hq/empty-branch', plan: { kind: 'change', summary: '', pieces: [] } });
  engine.itemAction(item.id, 'merge');
  const card = await waitFor('card again', () => openCard(item.id, 'merge'));
  assert.match(card.facts, /nothing that isn't already on main/);
  assert.equal(state(item.id), 'review');
  assert.equal(hq.store.getItem(item.id)!.merge_sha, null);
  engine.itemAction(item.id, 'stop');
  assert.equal(openCard(item.id, 'merge'), undefined, 'stopping withdraws its cards');
  engine.itemAction(item.id, 'cancel');
});

// ---- pieces on their own ----

test('usage limits are read from what the CLI says, with a reset time when it gives one', () => {
  const now = Date.parse('2026-12-18T20:00:00Z'); // 12:00 in Los Angeles
  const epoch = detectLimit('Claude AI usage limit reached|1797631200', { errored: true, now });
  assert.equal(epoch?.resets_at, new Date(1797631200 * 1000).toISOString());
  assert.equal(epoch?.parsed, true);
  const clock = detectLimit("5-hour limit reached ∙ resets 3pm (America/Los_Angeles)", { errored: true, now });
  assert.equal(clock?.resets_at, '2026-12-18T23:00:00.000Z');
  assert.equal(parseReset('Try again in 20 minutes', 'UTC', now), now + 20 * 60_000);
  assert.equal(parseReset('resets at 2026-12-19T01:00:00Z', 'UTC', now), Date.parse('2026-12-19T01:00:00Z'));
  assert.equal(nextClockTime(9, 0, 'America/Los_Angeles', now), Date.parse('2026-12-19T17:00:00Z'), 'a time already past is tomorrow');
  const guess = detectLimit('API Error: 429 rate_limit_error', { errored: true, now });
  assert.equal(guess?.parsed, false);
  assert.equal(guess?.resets_at, new Date(now + 3600_000).toISOString(), 'no time given: an hour');
  assert.equal(detectLimit('API Error: 429 rate_limit_error', { errored: false, now }), null, 'weak words only count on an error');
  assert.equal(detectLimit('Added rate limiting to the API.\n```handoff\n{"did":"x"}\n```', { errored: false, now }), null);
  assert.equal(detectLimit('Something else broke', { errored: true, now }), null);

  const s = new ClaudeStream('opus', 'high', 'default');
  s.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5', permissionMode: 'default', mcp_servers: [] }));
  const soon = Math.floor(Date.now() / 1000) + 3600;
  s.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: soon } }));
  s.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: 's', permission_denials: [] }));
  assert.equal(claudeLimit(s, { code: 1, stderrTail: '' })?.resets_at, new Date(soon * 1000).toISOString());
  const ok = new ClaudeStream('opus', 'high', 'default');
  ok.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done. We now handle the usage limit reached case.\n```handoff\n{"did":"x"}\n```', session_id: 's', permission_denials: [] }));
  assert.equal(claudeLimit(ok, { code: 0, stderrTail: '' }), null, 'a finished run that talks about limits is not a limit');
});

test('Claude stream parser reads init, tool use and a result with refusals', () => {
  const s = new ClaudeStream('opus', 'xhigh', expectedPermissionMode(['--dangerously-skip-permissions']));
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus-5-5', permissionMode: 'bypassPermissions', cwd: '/w', claude_code_version: '2.1.352',
      tools: ['Bash', 'Read', 'Edit'], mcp_servers: [{ name: 'hq', status: 'connected' }, { name: 'figma', status: 'failed' }], slash_commands: ['a', 'b'] },
    { type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'server/src/x.ts' } }] } },
    { type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'text', text: 'Done.\n```handoff\n{"did":"fixed x","evidence":"tests","not_done":"nothing","unsure":"nothing","next":"merge","review_wanted":true}\n```' }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', total_cost_usd: 1.25, num_turns: 7,
      result: 'Done.\n```handoff\n{"did":"fixed x","evidence":"tests","not_done":"nothing","unsure":"nothing","next":"merge","review_wanted":true}\n```',
      permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf /tmp/x' } }] },
  ].map(l => JSON.stringify(l));
  const progress = lines.map(l => s.push(l));
  assert.equal(s.sessionId, 'sess-1');
  assert.equal(s.ranAs?.model, 'claude-opus-5-5');
  assert.equal(s.ranAs?.tools, 3);
  assert.equal(s.ranAs?.skills, 2);
  assert.deepEqual(s.ranAs?.warnings, ['MCP server figma is failed'], 'opus matches claude-opus-5-5; only the failed server is flagged');
  assert.equal(progress[1]?.line, 'Edit server/src/x.ts');
  assert.equal(s.result?.cost, 1.25);
  assert.equal(s.result?.turns, 7);
  assert.deepEqual(s.result?.denials, ['Bash rm -rf /tmp/x']);
  assert.equal(s.push('not json at all')?.line, 'not json at all');

  const weak = new ClaudeStream('opus', 'high', 'bypassPermissions');
  weak.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-sonnet-5-5', permissionMode: 'default', mcp_servers: [] }));
  assert.equal(weak.ranAs?.warnings.length, 2, 'a weaker model and a different permission mode are both flagged');

  // Shape seen from Claude Code 2.1.352: an API error can still say subtype "success".
  const failed = new ClaudeStream('haiku', 'low', 'default');
  failed.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's2', model: 'claude-haiku-5-5', permissionMode: 'default', tools: [], mcp_servers: [] }));
  assert.deepEqual(failed.ranAs?.warnings, []);
  failed.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'Authentication error', session_id: 's2', total_cost_usd: 0, num_turns: 1, permission_denials: [] }));
  assert.equal(failed.result?.isError, true);
  assert.equal(failed.result?.reason, 'api_error');
});

test('plans are parsed forgivingly and never point at a teammate that is off', () => {
  const raw = parsePlan('Thinking...\n```plan\n{"kind":"change","summary":"s","pieces":[{"title":"t","teammate":"grok-cli","model":"x","effort":"turbo","brief":"b","done_when":"d","risks":["money","nonsense"]}]}\n```');
  assert.ok(raw);
  const plan = normalizePlan(raw, hq.settings);
  assert.equal(plan.pieces[0].teammate, 'mock');
  assert.equal(plan.pieces[0].model, 'mock');
  assert.equal(plan.pieces[0].effort, 'high');
  assert.deepEqual(plan.pieces[0].risks, ['money']);
  assert.equal(parsePlan('no plan here'), null);
  const h = heuristicPlan({ title: 'How does it work?', body: 'How does it work?' } as Item, hq.settings);
  assert.equal(h.kind, 'question');
});

test('checks stop at the first failure and keep its output', async () => {
  const out = await runChecks(['true', 'echo boom; exit 3', 'echo never'], dir);
  assert.equal(out.passed, false);
  assert.equal(out.results.length, 2);
  assert.equal(out.results[1].exit, 3);
  assert.match(out.results[1].output_tail, /boom/);
  assert.deepEqual((await runChecks([], dir)).note, 'no checks set up for this project');
});

test('Grok cloud adapter: create, poll to the end, read the handoff (fake API)', async () => {
  const calls: string[] = [];
  let polls = 0;
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(`${init?.method} ${new URL(u).pathname}`);
    const body = u.endsWith('/v1/agents') ? { id: 'ag_1', status: 'RUNNING', model: { id: 'grok-4.7' } }
      : { id: 'ag_1', status: ++polls < 2 ? 'RUNNING' : 'FINISHED', model: { id: 'grok-4.7' }, target: { branchName: 'cursor/x' },
        summary: 'ok\n```handoff\n{"did":"made it","evidence":"e","not_done":"nothing","unsure":"nothing","next":"merge","review_wanted":false}\n```' };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const a = createGrokCloudAdapter({ apiKey: 'k', apiBase: 'https://api.example', fetch: fake, pollMs: 5 });
  const item = { id: 1, title: 't', body: 'b' } as Item;
  const h = a.start({
    run: { id: 1, role: 'builder' } as never, item, project: { default_branch: 'main' } as never,
    teammate: { id: 'grok-cloud', name: 'Grok', models: ['grok-4.7'] } as never, prompt: 'p', system: 's', cwd: null, model: 'grok-4.7', effort: 'high',
    logPath: join(dir, 'grok.log'), wallClockMs: 60_000, repoUrl: 'https://github.com/o/r',
  }, () => undefined);
  const r = await h.done;
  assert.equal(r.status, 'succeeded');
  assert.equal(r.session_id, 'ag_1');
  assert.equal(r.handoff?.did, 'made it');
  assert.equal(r.remote_branch, 'cursor/x');
  assert.ok(r.ran_as?.warnings.some(w => /not yet verified/.test(w)));
  assert.equal(calls[0], 'POST /v1/agents');
  assert.ok(readFileSync(join(dir, 'grok.log'), 'utf8').includes('ag_1'));

  const noKey = createGrokCloudAdapter({ apiKey: null, apiBase: 'https://api.example', fetch: fake });
  const r2 = await noKey.start({ run: { id: 2 } as never, item, project: { default_branch: 'main' } as never, teammate: {} as never, prompt: 'p', system: '', cwd: null, model: 'm', effort: 'high', logPath: join(dir, 'g2.log'), wallClockMs: 1000 }, () => undefined).done;
  assert.equal(r2.status, 'failed');
  assert.match(r2.error!, /GROK_API_KEY/);
});

// ---- these two replace the engine, so they run last ----

test('after a restart, runs left running are marked failed and their items continue warm', async () => {
  engine.stop();
  const item = hq.store.createItem({ project_id: 'demo', title: 'Interrupted', body: 'mock:question', kind: 'research', state: 'running', teammate: 'mock', model: 'mock', effort: 'high', session_ref: 'mock-interrupted', plan: { kind: 'research', summary: '', pieces: [] } });
  const old = hq.store.createRun({ item_id: item.id, project_id: 'demo', teammate: 'mock', role: 'researcher', adapter: 'mock', model_requested: 'mock', effort_requested: 'high', status: 'running', session_id: 'mock-interrupted' });
  sh(repo, 'branch', '-f', 'hq/rescued', 'main');
  const orphan = hq.store.createItem({ project_id: 'demo', title: 'Merge was in flight', body: 'x', kind: 'change', state: 'review', teammate: 'mock', branch: 'hq/rescued', plan: { kind: 'change', summary: '', pieces: [] } });
  engine = new Engine(hq, { tickMs: 100 });
  engine.start();
  assert.ok(openCard(orphan.id, 'merge'), 'an item left in review with no card gets its card back');
  engine.itemAction(orphan.id, 'cancel');
  assert.equal(hq.store.getRun(old.id)!.status, 'failed');
  assert.equal(hq.store.getRun(old.id)!.error, 'box restarted');
  await waitFor('done', () => state(item.id) === 'done');
  const again = hq.store.listRuns({ item_id: item.id })[0];
  assert.equal(again.resume_of, old.id);
  assert.equal(again.session_id, 'mock-interrupted');
});

test('a teammate that goes quiet raises an alarm, is stopped and tried again, then waits for him', async () => {
  hq.settings.stall_minutes = 0.01; // 0.6 s
  process.env.HQ_MOCK_DELAY_MS = '4000';
  try {
    const item = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Slow one', body: 'mock:question', kind: 'research' });
    await waitFor('stuck for good', () => hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'item.stuck'), 20_000);
    assert.equal(state(item.id), 'stuck');
    const alarms = hq.store.listEvents({ item_id: item.id }).filter(e => e.type === 'teammate.quiet');
    assert.equal(alarms.length, 3);
    assert.ok(alarms.every(a => a.importance === 'alarm'));
    const runs = hq.store.listRuns({ item_id: item.id });
    assert.equal(runs.length, 3);
    assert.ok(runs.every(r => r.status === 'cancelled'));
    assert.equal(runs[2].role, 'researcher');
    assert.equal(runs[1].role, 'retry');
    assert.equal(runs[1].resume_of, runs[2].id, 'the first retry after going quiet continues the same session');
  } finally {
    hq.settings.stall_minutes = 20;
    process.env.HQ_MOCK_DELAY_MS = '40';
  }
});

test('waking a failed item gives it a fresh count, like Retry', async () => {
  const plan = { kind: 'research' as const, summary: 'x', pieces: [{ title: 'Look again', teammate: 'mock', model: 'mock', effort: 'high', brief: 'mock:question', done_when: '', risks: [] }] };
  const item = hq.store.createItem({ project_id: 'demo', title: 'Gave up earlier', body: 'mock:question', kind: 'research', state: 'failed', teammate: 'mock', model: 'mock', effort: 'high', failures: 3, plan });
  hq.store.setKv(`switched:${item.id}`, '1');
  const woken = engine.ops.wake('duet', { item_id: item.id, reason: 'the fixture it needed is back' });
  assert.equal(woken.failures, 0, 'the count starts again');
  assert.equal(hq.store.getKv(`switched:${item.id}`), '');
  await waitFor('done', () => state(item.id) === 'done');
  assert.ok(hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'item.woken' && e.actor === 'duet'));
});

test('a teammate keeps the project notes current through the team tools, and the owner sees it', () => {
  hq.store.upsertProject({ id: 'demo', name: 'Demo', notes: 'Run tests with npm test.\nThe old API is fragile.' });
  const p = engine.ops.updateProjectNotes('mock', { project_id: 'demo', notes: 'Run tests with npm test.\nThe fixture DB must be running for the PM tests.', why: 'the old API was removed' });
  assert.equal(p.notes, 'Run tests with npm test.\nThe fixture DB must be running for the PM tests.');
  const ev = hq.store.listEvents({ project_id: 'demo', limit: 20 }).find(e => e.type === 'project.notes_updated')!;
  assert.equal(ev.importance, 'info');
  assert.equal(ev.actor, 'mock');
  assert.match(ev.summary, /updated Demo's notes \(\+1 −1 lines; "The fixture DB/);
  assert.deepEqual(ev.data.removed, ['The old API is fragile.']);
  assert.throws(() => engine.ops.updateProjectNotes('mock', { project_id: 'demo', notes: 'x'.repeat(4001), why: 'too long' }), /keep them under 4000/);
  assert.throws(() => engine.ops.updateProjectNotes('mock', { project_id: 'nope', notes: 'x', why: 'y' }), /unknown project/);
  const before = hq.store.listEvents({ limit: 1000 }).length;
  engine.ops.updateProjectNotes('mock', { project_id: 'demo', notes: p.notes, why: 'same' });
  assert.equal(hq.store.listEvents({ limit: 1000 }).length, before, 'no change, no event');
});

test('the box remembers the commits it pushes, so GitHub reports of them are not outside pushes', async () => {
  const bare = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  sh(repo, 'remote', 'add', 'origin', bare);
  try {
    const out = await git.push(repo, 'origin', 'main', sha => rememberPush(hq, sha));
    assert.ok(out.ok, out.stderr);
    const head = sh(bare, 'rev-parse', 'main').trim();
    assert.ok(pushedByBox(hq, head));
    assert.ok(!pushedByBox(hq, '0'.repeat(40)));
    assert.ok(!pushedByBox(hq, 'f'.repeat(40)));
  } finally {
    sh(repo, 'remote', 'remove', 'origin');
  }
});

test('a teammate that is not signed in holds its work, says so once, checks again, and picks up warm', async () => {
  const failedBefore = engine.team().record.find(r => r.teammate === 'mock' && r.kind === 'research')?.failed ?? 0;
  const a = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'xhigh', title: 'Needs a login', body: 'mock:login mock:question', kind: 'research' });
  await waitFor('held', () => !!loginHold(hq, 'mock') && state(a.id) === 'queued');
  const first = hq.store.listRuns({ item_id: a.id })[0];
  assert.equal(first.status, 'failed');
  assert.match(first.error!, /^login:/);
  assert.equal(hq.store.getItem(a.id)!.failures, 0, 'a missing sign-in is not the teammate\'s failure');
  assert.equal(engine.items({}).find(i => i.id === a.id)!.waiting_on, 'Practice teammate needs signing in on the box');

  const b = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Also waits for the login', body: 'mock:question', kind: 'research' });
  await new Promise(r => setTimeout(r, 700));
  assert.equal(state(b.id), 'queued');
  assert.equal(hq.store.listRuns({ item_id: b.id }).length, 0, 'held work does not start before the check');
  const needed = hq.store.listEvents({ limit: 1000 }).filter(e => e.type === 'login.needed');
  assert.equal(needed.length, 1, 'said once per window');
  assert.equal(needed[0].importance, 'alarm');
  assert.match(needed[0].summary, /isn't signed in on the box/);

  // The recheck comes due: one item goes through, gets in, and the rest follow.
  const h = loginHold(hq, 'mock')!;
  hq.store.setKv('login:mock', JSON.stringify({ ...h, recheck_at: new Date(Date.now() - 1000).toISOString() }));
  await waitFor('both done', () => state(a.id) === 'done' && state(b.id) === 'done', 10_000);
  const runs = hq.store.listRuns({ item_id: a.id });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].resume_of, runs[1].id, 'picks up in the same session');
  assert.equal(runs[0].effort_requested, 'xhigh', 'never weaker than asked');
  assert.equal(loginHold(hq, 'mock'), null);
  assert.ok(hq.store.listEvents({ limit: 1000 }).some(e => e.type === 'login.cleared' && e.data.why === 'signed_in'));
  assert.equal(hq.store.listEvents({ limit: 1000 }).filter(e => e.type === 'login.needed').length, 1);

  // A new window is said again; his Resume clears it at once.
  const c = engine.launch({ project_id: 'demo', teammate: 'mock', model: 'mock', effort: 'high', title: 'Signed out again', body: 'mock:login mock:question', kind: 'research' });
  await waitFor('held again', () => !!loginHold(hq, 'mock') && state(c.id) === 'queued');
  assert.equal(hq.store.listEvents({ limit: 1000 }).filter(e => e.type === 'login.needed').length, 2);
  engine.control('resume', 'owner');
  await waitFor('done after resume', () => state(c.id) === 'done');
  assert.ok(hq.store.listEvents({ limit: 1000 }).some(e => e.type === 'login.cleared' && e.data.why === 'owner'));
  assert.equal(engine.team().record.find(r => r.teammate === 'mock' && r.kind === 'research')!.failed, failedBefore, 'not counted against the teammate');
});

test('sign-in failures are read from what Claude says, only when the run failed', () => {
  assert.match(detectLogin('Invalid API key · Please run /login', { errored: true })!, /Invalid API key/);
  assert.ok(detectLogin('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}', { errored: true }));
  assert.equal(detectLogin('Invalid API key · Please run /login', { errored: false }), null, 'a finished run never counts');
  assert.equal(detectLogin('MCP server "hq" failed: HTTP 401 Unauthorized', { errored: true }), null, 'one MCP server refusing a token is not the tool\'s own login');
  assert.equal(detectLogin('tests failed: expected 200, got 500', { errored: true }), null);
  const claude: TeammateConfig = { ...mock, id: 'claude', name: 'Claude Code', adapter: 'claude', vendor: 'anthropic', bin: 'claude' };
  assert.equal(loginAdvice(claude, 'claude'), "Claude isn't signed in on the box. Run `claude setup-token` as the hq user.");
  const s = new ClaudeStream('opus', 'high', 'bypassPermissions');
  s.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: 's', permission_denials: [] }));
  assert.match(claudeLogin(s, { code: 1, stderrTail: '' })!, /Please run \/login/);
  const ok = new ClaudeStream('opus', 'high', 'bypassPermissions');
  ok.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed the "not signed in" banner.\n```handoff\n{"did":"x"}\n```', session_id: 's', permission_denials: [] }));
  assert.equal(claudeLogin(ok, { code: 0, stderrTail: '' }), null);
});
