// The first items built from docs/NEXT.md: merging unverified work runs the
// checks first, checks the builder edited are pointed out, the nightly backup,
// the planner picking the project, the checks as the runner, and the weekly
// look at who does what. Real engine, real git, the practice teammate.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, readdirSync, readFileSync, chmodSync } from 'node:fs';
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

const mock: TeammateConfig = {
  id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice',
  models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 4,
};

function makeRepo(name: string, files: Record<string, string> = {}): string {
  const repo = join(dir, name);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const sh = (...a: string[]): string => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  sh('config', 'user.name', 'Test');
  sh('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), `# ${name}\n`);
  for (const [f, body] of Object.entries(files)) { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), body); }
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');
  return repo;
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
  dir = mkdtempSync(join(tmpdir(), 'hq-first-'));
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(dir, 'data'),
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 3600,
    teammates: [mock],
    // Off until the backup test turns it on, so the first night's copy isn't taken before there's anything in it.
    backup: { ...DEFAULT_SETTINGS.backup, enabled: false },
  };
  const secrets: Secrets = {
    ownerToken: null, grokbotWebhookUrl: null, grokbotToken: null, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: null, mcpTokens: {},
  };
  const store = new Store(settings.data_dir);
  hq = { settings, secrets, store, bus: new Bus(store) };
  store.upsertProject({ id: 'demo', name: 'Demo', repo_path: makeRepo('demo'), default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner', brief: 'A practice project.' });
  store.upsertProject({ id: 'strict', name: 'Strict', repo_path: makeRepo('strict'), default_branch: 'main', checks: ['echo "1 test failed: adds up" && test -f NEVER_THERE'], merge: 'owner', brief: 'Checks that never pass.' });
  engine = new Engine(hq, { tickMs: 500 });
  engine.start();
});

after(() => {
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ---- 1. merging unverified work ----

test('Merge on unverified work runs the checks first and merges when they pass', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', title: 'Refused but fine', body: 'mock:deny' });
  const card = await waitFor('unverified card', () => openCard(item.id, 'unverified'));
  assert.ok(card.options.some(o => o.key === 'merge'), 'the unverified card offers to check and merge');
  engine.itemAction(item.id, 'merge');
  await waitFor('merged', () => state(item.id) === 'done');
  assert.ok(hq.store.getItem(item.id)!.merge_sha);
  const notes = hq.store.listNotes({ item_id: item.id });
  assert.ok(notes.some(n => n.kind === 'check' && /Before merging/.test(n.body) && /passed: test -f MOCK_NOTES.md/.test(n.body)));
  const events = hq.store.listEvents({ item_id: item.id });
  assert.ok(events.some(e => e.type === 'item.checking' && e.data.before_merge === true));
  assert.ok(!openCard(item.id, 'unverified'), 'the unverified card is gone once it merged');
});

test('when those checks fail it stays unmerged, says why on a card, and "merge anyway" is his to choose', async () => {
  const item = engine.launch({ project_id: 'strict', teammate: 'mock', title: 'Refused and broken', body: 'mock:deny' });
  const uv = await waitFor('unverified card', () => openCard(item.id, 'unverified'));
  engine.answer(uv.id, 'merge', null, 'desk');
  const card = await waitFor('checks-failed card', () => openCard(item.id, 'merge'));
  assert.equal(state(item.id), 'unverified', 'nothing merged');
  assert.match(card.question, /checks failed on #\d+, so I didn't merge it/);
  assert.match(card.facts, /Failed: echo/);
  assert.match(card.facts, /1 test failed: adds up/, 'the failing output is on the card');
  assert.equal(card.default_key, null, 'it never merges by itself');
  assert.equal(card.timeout_at, null);
  assert.deepEqual(card.options.map(o => o.key), ['fix', 'merge_anyway', 'look']);
  assert.ok(!openCard(item.id, 'unverified'), 'one card, not two');
  const ev = hq.store.listEvents({ item_id: item.id }).find(e => e.type === 'item.merge_checks_failed');
  assert.equal(ev?.importance, 'notable');
  assert.equal(hq.store.getItem(item.id)!.merge_sha, null);

  engine.answer(card.id, 'merge_anyway', null, 'desk');
  await waitFor('merged anyway', () => state(item.id) === 'done');
  assert.ok(hq.store.listNotes({ item_id: item.id }).some(n => /Merged anyway/.test(n.body)));
});

test('"send it back to fix" gives the failing output to the same session', async () => {
  const item = engine.launch({ project_id: 'strict', teammate: 'mock', title: 'Refused, then fixed', body: 'mock:deny' });
  await waitFor('unverified', () => openCard(item.id, 'unverified'));
  engine.itemAction(item.id, 'merge');
  const card = await waitFor('checks-failed card', () => openCard(item.id, 'merge'));
  const before = hq.store.listRuns({ item_id: item.id }).length;
  engine.answer(card.id, 'fix', null, 'desk');
  await waitFor('another run', () => hq.store.listRuns({ item_id: item.id }).length > before);
  const runs = hq.store.listRuns({ item_id: item.id });
  assert.equal(runs[0].session_id, runs[runs.length - 1].session_id, 'warm: the same session');
  await waitFor('settled', () => ['unverified', 'review', 'failed', 'queued'].includes(state(item.id)) && !hq.store.listRuns({ item_id: item.id, statuses: ['running', 'starting'] }).length);
  engine.itemAction(item.id, 'cancel');
});

test('merge_anyway is an item action too', async () => {
  const item = engine.launch({ project_id: 'strict', teammate: 'mock', title: 'Straight through', body: 'mock:deny' });
  await waitFor('unverified', () => openCard(item.id, 'unverified'));
  engine.itemAction(item.id, 'merge_anyway', 'I checked it by hand');
  await waitFor('merged', () => state(item.id) === 'done');
  assert.ok(!hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'item.merge_checks_failed'), 'no checks ran');
});

// ---- 2. checks the builder can change ----

test('checkEdits finds the files the checks lean on, and nothing else', async () => {
  const { checkEdits, describeCheckEdits } = await import('../src/engine/checks.ts');
  const checks = ['npm run typecheck', 'node --test server/test/*.test.ts', 'bash scripts/check.sh'];
  const changed = [
    'server/src/engine/engine.ts', 'server/test/engine.test.ts', 'scripts/check.sh', 'package.json', 'desk/src/App.test.tsx',
    'tests/fixtures/a.json', '.github/workflows/ci.yml', 'tsconfig.json', 'docs/API.md', 'pkg/thing_test.go', 'lib/test_x.py',
  ];
  const edits = checkEdits(checks, changed, p => p === 'package.json');
  const paths = edits.map(e => e.path);
  assert.deepEqual(paths, ['server/test/engine.test.ts', 'scripts/check.sh', 'package.json', 'desk/src/App.test.tsx', 'tests/fixtures/a.json', '.github/workflows/ci.yml', 'tsconfig.json', 'pkg/thing_test.go', 'lib/test_x.py']);
  assert.match(edits[0].why, /checks name it: server\/test\/\*\.test\.ts/);
  assert.deepEqual(checkEdits(checks, ['package.json'], () => false), [], 'a package.json whose scripts stayed the same is fine');
  assert.equal(describeCheckEdits([]), '');
  assert.match(describeCheckEdits(edits, 2), /^This change edits the tests the checks run: server\/test\/engine\.test\.ts .*, and 7 more\./);
  const { reviewerPrompt } = await import('../src/engine/context.ts');
  const it = hq.store.listItems({ limit: 1 })[0];
  const run = { handoff: null } as unknown as import('../src/types.ts').Run;
  assert.match(reviewerPrompt({ item: it, project: hq.store.getProject('demo')!, run, diffstat: '', patch: '', checks: '', money: false, checkEdits: describeCheckEdits(edits) }), /did a test change to fit the code/);
});

test('a change that edits what the checks run says so on the item and the merge card', async () => {
  const item = engine.launch({ project_id: 'demo', teammate: 'mock', title: 'Touches the checked file', body: 'do it' });
  const card = await waitFor('merge card', () => openCard(item.id, 'merge'));
  assert.match(card.facts, /This change edits the tests the checks run: MOCK_NOTES\.md \(the checks name it: MOCK_NOTES\.md\)/);
  assert.ok(hq.store.listNotes({ item_id: item.id }).some(n => n.kind === 'check' && /edits the tests the checks run/.test(n.body)));
  const ev = hq.store.listEvents({ item_id: item.id }).filter(e => e.type === 'item.checks_edited');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].importance, 'info', 'information, not a gate');
  engine.itemAction(item.id, 'cancel');

  const other = engine.launch({ project_id: 'strict', teammate: 'mock', title: 'Leaves the checks alone', body: 'mock:deny' });
  await waitFor('unverified', () => openCard(other.id, 'unverified'));
  engine.itemAction(other.id, 'merge');
  const fail = await waitFor('checks-failed card', () => openCard(other.id, 'merge'));
  assert.doesNotMatch(fail.facts, /edits the tests/);
  engine.itemAction(other.id, 'cancel');
});

// ---- 3. nightly backup ----

test('the box backs up hq.db once a day at the set time, keeps the newest ones, and says so', async () => {
  const { utimesSync, writeFileSync: write } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { localClock } = await import('../src/engine/util.ts');
  const dirB = join(hq.settings.data_dir, 'backups');
  mkdirSync(dirB, { recursive: true });
  // Sixteen older backups, oldest first.
  for (let i = 0; i < 16; i++) {
    const f = join(dirB, `hq-2026-11-${String(i + 1).padStart(2, '0')}.db`);
    write(f, 'old');
    const t = new Date(Date.UTC(2026, 10, i + 1)).getTime() / 1000;
    utimesSync(f, t, t);
  }
  hq.store.setKv('backup:last_day', '');
  hq.settings.backup = { enabled: true, time: '00:00', keep: 14, dir: '' };
  const ev = await waitFor('backup.done', () => hq.store.listEvents({ limit: 500 }).find(e => e.type === 'backup.done'));
  const day = localClock(hq.settings.timezone).day;
  assert.equal(ev.importance, 'info');
  assert.match(ev.summary, new RegExp(`Backed up the box's memory to hq-${day}\\.db \\(\\d+ KB, \\d+ items\\); keeping the newest 14`));
  assert.equal(hq.store.getKv('backup:last_day'), day);
  const files = readdirSync(dirB).filter(f => f.endsWith('.db')).sort();
  assert.equal(files.length, 14, 'only the newest 14 are kept');
  assert.ok(files.includes(`hq-${day}.db`));
  assert.ok(!files.includes('hq-2026-11-01.db') && !files.includes('hq-2026-11-03.db'), 'the oldest went');
  const copy = new DatabaseSync(join(dirB, `hq-${day}.db`), { readOnly: true });
  assert.ok(Number((copy.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n) > 0, 'a real, readable copy');
  copy.close();
  // Once a day: the next ticks don't take another.
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(hq.store.listEvents({ limit: 500 }).filter(e => e.type === 'backup.done').length, 1);

  // One he asks for is named with the time, so it never replaces the night's.
  engine.control('backup', 'desk');
  await waitFor('second backup', () => hq.store.listEvents({ limit: 500 }).filter(e => e.type === 'backup.done').length === 2);
  assert.ok(readdirSync(dirB).some(f => new RegExp(`^hq-${day}-\\d{6}\\.db$`).test(f)));
  assert.equal(engine.backups().backups.length, 14);
});

test('a failed backup raises one alarm a day and tries again later', async () => {
  const { writeFileSync: write } = await import('node:fs');
  const blocker = join(dir, 'not-a-folder');
  write(blocker, 'x');
  hq.store.setKv('backup:last_day', '');
  hq.store.setKv('backup:alarmed_day', '');
  hq.settings.backup = { enabled: true, time: '00:00', keep: 14, dir: blocker };
  const ev = await waitFor('backup.failed', () => hq.store.listEvents({ limit: 500 }).find(e => e.type === 'backup.failed'));
  assert.equal(ev.importance, 'alarm');
  assert.match(ev.summary, /The backup of hq\.db didn't work: .*Nothing else is affected; the box tries again in an hour\./);
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(hq.store.listEvents({ limit: 500 }).filter(e => e.type === 'backup.failed').length, 1, 'not again on the next tick');
  // Back to a folder that works: the next try says it works again.
  hq.settings.backup = { enabled: true, time: '00:00', keep: 14, dir: '' };
  hq.store.setKv('backup:failed_at', new Date(Date.now() - 2 * 3600_000).toISOString());
  const ok = await waitFor('backup works again', () => hq.store.listEvents({ limit: 500 }).filter(e => e.type === 'backup.done').find(e => /working again/.test(e.summary)));
  assert.equal(ok.importance, 'info');
  hq.settings.backup = { enabled: false, time: '03:30', keep: 14, dir: '' };
});

// ---- 4. the planner picks the project ----

// Another box of its own: settings on top of the test ones, and engine options.
function otherBox(over: Partial<Settings> = {}, opts: { practicePlanner?: boolean } = {}): { hq: Hq; engine: Engine; close: () => void } {
  const d = mkdtempSync(join(tmpdir(), 'hq-box-'));
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(d, 'data'),
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 3600,
    backup: { enabled: false, time: '03:30', keep: 14, dir: '' },
    teammates: [mock],
    ...over,
  };
  const secrets: Secrets = {
    ownerToken: null, grokbotWebhookUrl: null, grokbotToken: null, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: null, mcpTokens: {},
  };
  const store = new Store(settings.data_dir);
  const box: Hq = { settings, secrets, store, bus: new Bus(store) };
  const e = new Engine(box, { tickMs: 500, ...opts });
  e.start();
  return { hq: box, engine: e, close: () => { e.stop(); rmSync(d, { recursive: true, force: true }); } };
}

test('an ask that names no project: the planner picks one from the briefs, and the card says which', async () => {
  const b = otherBox({}, { practicePlanner: true }); // its practice teammate really plans
  try {
    b.hq.store.upsertProject({ id: 'pm', name: 'PM', brief: 'The trading bot.' });
    b.hq.store.upsertProject({ id: 'ltsg', name: 'LTSG', brief: 'The desk and switchboard (pick me).' });
    // PM was busy last, so the old rule would have put it there.
    b.hq.store.createItem({ project_id: 'pm', title: 'earlier', body: 'earlier', source: 'owner', state: 'done' });
    const item = b.engine.ask('Make the board load faster', { source: 'owner' });
    assert.equal(item.project_id, 'pm', 'it starts in the most recently active project');
    const card = await waitFor('plan card', () => b.hq.store.listDecisions({ status: 'open', item_id: item.id }).find(d => d.kind === 'plan'));
    const it = b.hq.store.getItem(item.id)!;
    assert.equal(it.project_id, 'ltsg', 'the planner moved it');
    assert.equal(it.plan?.project_pick, 'planner');
    assert.equal(card.project_id, 'ltsg');
    assert.match(card.question, /^In LTSG: go ahead with Make the board load faster\?$/);
    assert.match(card.facts, /^In LTSG: the planner picked it \(practice: the ask said so\), since you didn't name a project\./);
    assert.ok(card.options.some(o => o.key === 'project:pm' && o.label === 'Put it in PM'), 'the other project is one tap away');
    const moved = b.hq.store.listEvents({ item_id: item.id }).find(e => e.type === 'item.moved');
    assert.match(moved!.summary, /goes to LTSG \(was PM\)/);
    const planRun = b.hq.store.listRuns({ item_id: item.id }).find(r => r.role === 'planner');
    assert.ok(planRun, 'a real planner run');

    // He names the project himself: no pick, no extra options.
    const named = b.engine.ask('Tighten the PM risk check', { source: 'owner' });
    const c2 = await waitFor('plan card', () => b.hq.store.listDecisions({ status: 'open', item_id: named.id }).find(d => d.kind === 'plan'));
    assert.equal(b.hq.store.getItem(named.id)!.project_id, 'pm');
    assert.match(c2.question, /^Go ahead with/);
    assert.ok(!c2.options.some(o => o.key.startsWith('project:')));
  } finally { b.close(); }
});

test('with no planner it says the project is a guess, and he can move it with one tap', async () => {
  // The main box plans by itself (no practice planner).
  const item = engine.ask('Tidy up the readme wording', { source: 'owner' });
  const card = await waitFor('plan card', () => openCard(item.id, 'plan'));
  const it = hq.store.getItem(item.id)!;
  assert.equal(it.plan?.project_pick, 'guessed');
  const here = hq.store.getProject(it.project_id)!;
  assert.match(card.facts, new RegExp(`^In ${here.name}: a guess \\(the most recently active project\\), since you didn't name one and no planner could pick\\.`));
  const other = card.options.find(o => o.key.startsWith('project:'))!;
  assert.ok(other, 'another project is offered');
  const to = other.key.slice('project:'.length);
  engine.answer(card.id, other.key, null, 'desk');
  const again = await waitFor('a new plan card', () => hq.store.listDecisions({ status: 'open', item_id: item.id }).find(d => d.kind === 'plan' && d.id !== card.id));
  assert.equal(hq.store.getItem(item.id)!.project_id, to);
  assert.equal(hq.store.getItem(item.id)!.plan?.project_pick, undefined, 'his pick stands; no guess on the new card');
  assert.match(again.question, /^Go ahead with/);
  assert.ok(hq.store.listEvents({ item_id: item.id }).some(e => e.type === 'item.moved' && e.actor === 'owner'));
  engine.itemAction(item.id, 'cancel');
});

// ---- 5. the checks as the runner ----
// A fake sudo (no real sudo, no second user): records how it's called, refuses
// while a file says so, and otherwise starts the command like sudo without a terminal.

const FAKE_SUDO = (log: string, home: string, denyFile: string): string => `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, envKeys: Object.keys(process.env).sort() }) + '\\n');
if (existsSync(${JSON.stringify(denyFile)})) { process.stderr.write('sudo: a password is required\\n'); process.exit(1); }
let i = 0;
const want = s => { if (argv[i] !== s) { process.stderr.write('sudo: fake sudo expected ' + s + ' at ' + i + '\\n'); process.exit(1); } i++; };
want('-n'); want('-u'); const user = argv[i++];
let keep = [];
if (argv[i] && argv[i].startsWith('--preserve-env=')) keep = argv[i++].slice('--preserve-env='.length).split(',');
want('--');
const [cmd, ...rest] = argv.slice(i);
if (!cmd || !cmd.startsWith('/')) { process.stderr.write('sudo: ' + cmd + ': command not found\\n'); process.exit(1); }
const env = { HOME: ${JSON.stringify(home)}, USER: user, LOGNAME: user };
for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
const child = spawn(cmd, rest, { stdio: 'inherit', env });
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { try { child.kill(s); } catch {} });
child.on('error', e => { process.stderr.write('sudo: ' + e.message + '\\n'); process.exit(1); });
child.on('exit', (code, sig) => { if (sig) { process.removeAllListeners(sig); process.kill(process.pid, sig); } else process.exit(code ?? 1); });
`;

function fakeSudo(): { sudo: string; log: string; deny: string; home: string; calls: () => { argv: string[]; envKeys: string[] }[] } {
  const d = mkdtempSync(join(tmpdir(), 'hq-sudo-'));
  const log = join(d, 'sudo.log');
  const home = join(d, 'runner-home');
  mkdirSync(home);
  const deny = join(d, 'deny');
  const sudo = join(d, 'sudo');
  writeFileSync(sudo, FAKE_SUDO(log, home, deny));
  chmodSync(sudo, 0o755);
  return { sudo, log, deny, home, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) };
}

test('checks run as the runner through sudo, with the box secrets left out and the same results', async () => {
  const { runChecks, describeChecks } = await import('../src/engine/checks.ts');
  const { resolveBin } = await import('../src/adapters/runas.ts');
  const f = fakeSudo();
  const as = { user: 'hq-runner', sudo: f.sudo, group: '', pkill: resolveBin('pkill'), shell: '/bin/bash' };
  const wt = mkdtempSync(join(tmpdir(), 'hq-wt-'));
  process.env.HQ_OWNER_TOKEN = 'box-secret';
  try {
    const ok = await runChecks(['echo "as=$USER home=$HOME ci=$CI token=${HQ_OWNER_TOKEN:-none}" && pwd'], wt, 30_000, as);
    assert.equal(ok.passed, true);
    assert.match(ok.results[0].output_tail, new RegExp(`as=hq-runner home=${f.home} ci=1 token=none`));
    assert.match(ok.results[0].output_tail, new RegExp(wt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'in the worktree');
    const call = f.calls()[0];
    assert.deepEqual(call.argv.slice(0, 3), ['-n', '-u', 'hq-runner']);
    assert.match(call.argv[3], /^--preserve-env=/);
    assert.ok(!call.argv[3].includes('HQ_OWNER_TOKEN'), 'the box secret is never passed');
    assert.ok(call.argv[3].split(',').includes('CI'));
    assert.deepEqual(call.argv.slice(4, 7), ['--', '/bin/bash', '-lc']);
    assert.ok(!call.argv.some(a => a.includes('box-secret')), 'no value on the command line');

    const bad = await runChecks(['echo "2 failing"; exit 3'], wt, 30_000, as);
    assert.equal(bad.passed, false);
    assert.equal(bad.refused, undefined, "a failing check is the work's, not sudo's");
    assert.equal(bad.results[0].exit, 3);
    assert.match(describeChecks(bad), /FAILED: echo "2 failing"; exit 3 \(.*exit 3\)/, 'reported the same way as before');

    // The wall clock still stops what the check started, through sudo.
    const slow = await runChecks(['sleep 30'], wt, 600, as);
    assert.equal(slow.passed, false);
    assert.match(slow.results[0].output_tail, /stopped after/);
    assert.ok(slow.results[0].seconds < 10);

    writeFileSync(f.deny, '');
    const refused = await runChecks(['true'], wt, 30_000, as);
    assert.equal(refused.passed, false);
    assert.equal(refused.refused, 'sudo: a password is required');
  } finally {
    delete process.env.HQ_OWNER_TOKEN;
    rmSync(wt, { recursive: true, force: true });
  }
});

test('with the runner set, the engine runs the checks as the runner; if sudo refuses, the checks wait (one alarm) and run once it works', async () => {
  const { resolveBin } = await import('../src/adapters/runas.ts');
  const f = fakeSudo();
  writeFileSync(f.deny, ''); // sudo isn't set up yet
  const b = otherBox({ runner: { user: 'hq-runner', sudo: f.sudo, group: '', pkill: resolveBin('pkill'), check_shell: '/bin/bash' } });
  try {
    b.hq.store.upsertProject({ id: 'demo', name: 'Demo', repo_path: makeRepo(`runner-${Date.now()}`), default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner' });
    const alarm = await waitFor('runner alarm', () => b.hq.store.listEvents({ limit: 200 }).find(e => e.type === 'runner.unavailable'));
    assert.match(alarm.summary, /can't start the checks as hq-runner/);
    assert.match(String(alarm.data.sudoers), /NOPASSWD:SETENV: \/bin\/bash, /, 'the sudoers line it needs names the check shell');

    // The practice teammate runs as the box; its checks are the runner's.
    const item = b.engine.launch({ project_id: 'demo', teammate: 'mock', title: 'Checked as the runner', body: 'do it' });
    await waitFor('checks held', () => b.hq.store.listEvents({ item_id: item.id }).find(e => e.type === 'item.waiting' && e.data.checks_held));
    assert.equal(b.hq.store.getItem(item.id)!.state, 'checking', 'the work is kept; only the checks wait');
    assert.equal(b.hq.store.getItem(item.id)!.failures, 0, 'not counted against the teammate');
    assert.equal(b.hq.store.listEvents({ limit: 500 }).filter(e => e.type === 'runner.unavailable').length, 1, 'one alarm');

    rmSync(f.deny);
    b.engine.control('resume', 'desk');
    const card = await waitFor('merge card', () => b.hq.store.listDecisions({ status: 'open', item_id: item.id }).find(d => d.kind === 'merge'), 20_000);
    assert.match(card.facts, /Checks: 1 passed/);
    assert.ok(f.calls().some(c => c.argv.includes('-lc') && c.argv.includes('test -f MOCK_NOTES.md')), 'the check ran through sudo');
    assert.equal(b.hq.store.listRuns({ item_id: item.id }).filter(r => r.role === 'builder').length, 1, 'the work itself was not redone');
  } finally { b.close(); }
});

// ---- 6. the weekly look at who does what ----

const other: TeammateConfig = {
  id: 'other', name: 'Other teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice too',
  models: ['fast'], default_model: 'fast', default_effort: 'xhigh', max_parallel: 2,
};

// A record: `n` change runs by a teammate, `merged` of them merged.
function seedRecord(h: Hq, who: string, model: string, n: number, merged: number): void {
  for (let i = 0; i < n; i++) {
    const it = h.store.createItem({ project_id: 'hq', title: `${who} work ${i}`, body: 'x', kind: 'change', state: 'done', merge_sha: i < merged ? `sha${who}${i}` : null, source: 'owner' });
    const started = new Date(Date.now() - 3600_000).toISOString();
    const r = h.store.createRun({ item_id: it.id, project_id: 'hq', teammate: who, role: 'builder', adapter: 'mock', model_requested: model, effort_requested: 'high', status: i < merged ? 'succeeded' : 'failed', started_at: started, last_output_at: started });
    h.store.updateRun(r.id, { started_at: started, ended_at: new Date(Date.parse(started) + 12 * 60_000).toISOString() });
  }
}

const routingCard = (h: Hq): Decision | undefined => h.store.listDecisions({ status: 'open' }).find(d => d.group_key === 'routing');

test('weekly look with no planner: a plain reading of the numbers, one card, and nothing changes until he approves', async () => {
  const b = otherBox({ teammates: [mock, other], weekly_look: { enabled: false, day: 'monday', time: '09:00' } });
  try {
    b.hq.store.upsertProject({ id: 'hq', name: 'LTSG', brief: 'The box itself.' });
    seedRecord(b.hq, 'mock', 'mock', 6, 1);
    seedRecord(b.hq, 'other', 'fast', 4, 4);
    b.engine.control('weekly_look', 'desk');
    const card = await waitFor('routing card', () => routingCard(b.hq));
    assert.equal(card.kind, 'other');
    assert.match(card.question, /^Change who gets which work\? 1 suggestion from this week's look$/);
    assert.match(card.facts, /plain reading of the numbers/);
    assert.match(card.facts, /From a plain reading of the numbers, because Practice teammate can't plan here\./, 'it says why the planner did not do it');
    assert.match(card.facts, /- change work to Other teammate on fast at xhigh: Other teammate on fast landed 4 of 4 change runs; Practice teammate on mock, which gets most of it, landed 1 of 6\./);
    assert.match(card.facts, /The record, last 7 days:\n- Practice teammate on mock, change: 1 of 6 landed \(1 merged, 0 undone\), 5 failed, ~12 min/);
    assert.deepEqual(card.options.map(o => o.key), ['approve', 'skip']);
    assert.equal(card.default_key, null, 'nothing changes without his answer');
    assert.equal(card.timeout_at, null);
    assert.equal(b.engine.team().routing ?? null, null, 'no guidance yet');

    // Asking again replaces the card: one card, never a pile.
    await new Promise(r => setTimeout(r, 20)); // the first look has finished
    b.engine.control('weekly_look', 'desk');
    await waitFor('replaced', () => { const c = routingCard(b.hq); return c && c.id !== card.id ? c : null; });
    assert.equal(b.hq.store.listDecisions({ status: 'open' }).filter(d => d.group_key === 'routing').length, 1);
    const fresh = routingCard(b.hq)!;

    b.engine.answer(fresh.id, 'approve', 'but keep hard bugs with the practice teammate', 'desk');
    const g = b.engine.team().routing!;
    assert.match(g.text, /change work: prefer Other teammate on fast at xhigh/);
    assert.match(g.text, /His note: but keep hard bugs with the practice teammate/);
    assert.ok(b.hq.store.listNotes({ kind: 'context' }).some(n => n.author === 'owner' && /Routing guidance he approved/.test(n.body)));
    assert.ok(b.hq.store.listEvents({ limit: 200 }).some(e => e.type === 'routing.approved'));
    // The planner reads it every plan.
    const guidance = (b.engine as unknown as { routingGuidance(): string | null }).routingGuidance();
    assert.match(guidance!, /prefer Other teammate/);
    const { plannerPrompt } = await import('../src/engine/planner.ts');
    const p = plannerPrompt({ item: b.hq.store.listItems({ limit: 1 })[0], project: b.hq.store.getProject('hq')!, projects: [], team: [mock], outcomes: [], lessons: [], ownerNotes: [], routing: guidance });
    assert.match(p, /## Routing guidance he approved\n- change work: prefer Other teammate/);
  } finally { b.close(); }
});

test('weekly look with the practice planner: its proposal on the card, and skip changes nothing', async () => {
  const b = otherBox({ teammates: [mock, other], weekly_look: { enabled: false, day: 'monday', time: '09:00' } }, { practicePlanner: true });
  try {
    b.hq.store.upsertProject({ id: 'hq', name: 'LTSG', brief: 'The box itself.' });
    seedRecord(b.hq, 'mock', 'mock', 5, 5);
    b.engine.control('weekly_look', 'desk');
    const card = await waitFor('routing card', () => routingCard(b.hq));
    assert.match(card.facts, /^Practice look: the practice teammate did all the work this week\./);
    assert.match(card.facts, /- change work to Practice teammate on mock at high: practice: it merged everything it was given/);
    assert.doesNotMatch(card.facts, /plain reading/);
    assert.equal(card.asked_by, 'mock');
    const look = b.hq.store.getItem(card.item_id!)!;
    assert.match(look.title, /^Weekly look at who does what/);
    assert.ok(b.hq.store.listRuns({ item_id: look.id }).some(r => r.role === 'planner' && r.status === 'succeeded'), 'the planner ran, and its run can be opened');
    b.engine.answer(card.id, 'skip', null, 'desk');
    assert.equal(b.engine.team().routing ?? null, null);
    assert.ok(b.hq.store.listEvents({ limit: 200 }).some(e => e.type === 'routing.skipped'));
  } finally { b.close(); }
});

test('the weekly look comes by itself once a week, and a quiet week makes no card', async () => {
  const { localClock } = await import('../src/engine/util.ts');
  const today = localClock(DEFAULT_SETTINGS.timezone);
  const b = otherBox({ weekly_look: { enabled: true, day: today.weekday, time: '00:00' } });
  try {
    const ev = await waitFor('quiet look', () => b.hq.store.listEvents({ limit: 100 }).find(e => e.type === 'routing.quiet'));
    assert.match(ev.summary, /too few to judge, so no card this week/);
    assert.equal(b.hq.store.getKv('weekly:last'), today.day);
    await new Promise(r => setTimeout(r, 1200));
    assert.equal(b.hq.store.listEvents({ limit: 100 }).filter(e => e.type === 'routing.quiet').length, 1, 'once a week');
    assert.equal(routingCard(b.hq), undefined);
  } finally { b.close(); }
});
