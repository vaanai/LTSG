// Teammates as another user (the `runner` setting), proved with a fake `sudo`:
// a small script that records how it was called, refuses when told to (like
// `sudo -n` without a rule), and otherwise behaves like sudo without a
// terminal: it keeps only the variables named in --preserve-env, sets HOME,
// USER and LOGNAME for the target user, starts the command as its own child
// and passes SIGTERM on to that child only. No real sudo, no real users, and
// the real `claude` is never run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { claudeAdapter } from '../src/adapters/claude.ts';
import { grokCliAdapter } from '../src/adapters/grok-cli.ts';
import { teammateEnv } from '../src/adapters/proc.ts';
import { asRunner, runAsFor, checkRunner, passesToRunner, resolveBin } from '../src/adapters/runas.ts';
import type { RunAs } from '../src/adapters/runas.ts';
import type { StartOpts } from '../src/adapters/types.ts';
import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings, Secrets, TeammateConfig } from '../src/config.ts';
import { Store } from '../src/store/db.ts';
import { Bus } from '../src/engine/hq.ts';
import type { Hq } from '../src/engine/hq.ts';
import { Engine } from '../src/engine/engine.ts';
import type { Item, Project, Run, Decision } from '../src/types.ts';

process.env.HQ_MOCK_DELAY_MS = '40';

let dir: string;
let sudo: string;
let sudoLog: string;
let fakeHome: string;
let fakeClaude: string;
let deny: string;
const PKILL = resolveBin('pkill');

const SUDO = (log: string, home: string, denyFile: string): string => `#!/usr/bin/env node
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

// A fake claude: records its argv and environment, prints an init and a result,
// or hangs with a child of its own.
const CLAUDE = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin: input }));
  const line = o => process.stdout.write(JSON.stringify(o) + '\\n');
  line({ type: 'system', subtype: 'init', session_id: 'sess-r', model: 'claude-opus-5-5', permissionMode: 'bypassPermissions', tools: [], mcp_servers: [] });
  if (process.env.FAKE_MODE === 'hang') {
    const c = spawn('sleep', ['300'], { stdio: 'ignore' });
    writeFileSync(process.env.FAKE_RECORD + '.child', String(c.pid));
    setInterval(() => {}, 1000);
    return;
  }
  const final = 'ok\\n\\\`\\\`\\\`handoff\\n{"did":"ran as the runner","evidence":"","not_done":"","unsure":"","next":""}\\n\\\`\\\`\\\`';
  line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: final, session_id: 'sess-r', permission_denials: [] });
});
`;

const runAs = (): RunAs => ({ user: 'hq-runner', sudo, group: '', pkill: PKILL });
const calls = (): { argv: string[]; envKeys: string[] }[] =>
  existsSync(sudoLog) ? readFileSync(sudoLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitFor<T>(what: string, fn: () => T | null | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hq-runner-'));
  sudoLog = join(dir, 'sudo.log');
  fakeHome = join(dir, 'runner-home');
  mkdirSync(fakeHome);
  deny = join(dir, 'deny');
  sudo = join(dir, 'sudo');
  writeFileSync(sudo, SUDO(sudoLog, fakeHome, deny));
  chmodSync(sudo, 0o755);
  fakeClaude = join(dir, 'claude');
  writeFileSync(fakeClaude, CLAUDE);
  chmodSync(fakeClaude, 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function claudeT(mode: string, record: string, extra: Partial<TeammateConfig> = {}): TeammateConfig {
  return {
    id: 'claude', name: 'Claude Code', adapter: 'claude', enabled: true, vendor: 'anthropic', good_at: '', models: ['opus'],
    default_model: 'opus', default_effort: 'high', max_parallel: 1, bin: fakeClaude, env: { FAKE_RECORD: record, FAKE_MODE: mode }, ...extra,
  };
}

function opts(t: TeammateConfig, extra: Partial<StartOpts> = {}): StartOpts {
  return {
    run: { id: 1 } as Run, item: { id: 1 } as Item, project: { id: 'p' } as Project, teammate: t,
    prompt: 'Do it.', system: 'How we work.', cwd: dir, model: 'opus', effort: 'high',
    logPath: join(dir, `run-${Math.random()}`, 'output.log'), wallClockMs: 60_000, runAs: runAs(), ...extra,
  };
}

test('runner settings: off by default; Claude and Grok CLI follow it, the practice teammate only by its own run_as', () => {
  const t = claudeT('ok', 'x');
  assert.equal(runAsFor(DEFAULT_SETTINGS, t), null, 'no runner unless it is set');
  const on = { runner: { ...DEFAULT_SETTINGS.runner, user: 'hq-runner' } };
  assert.equal(runAsFor(on, t)?.user, 'hq-runner');
  assert.equal(runAsFor(on, { ...t, adapter: 'grok-cli' })?.user, 'hq-runner');
  assert.equal(runAsFor(on, { ...t, run_as: '' }), null, 'run_as "" keeps a teammate with the box');
  assert.equal(runAsFor(on, { ...t, adapter: 'mock' }), null);
  assert.equal(runAsFor(DEFAULT_SETTINGS, { ...t, adapter: 'mock', run_as: 'someone' })?.user, 'someone');
  assert.equal(runAsFor(on, { ...t, adapter: 'grok-cloud' }), null, 'cloud teammates start nothing on the box');
  assert.equal(runAsFor(on, { ...t, adapter: 'pull' }), null);
});

test('asRunner: sudo -n -u <user> --preserve-env=<names> -- <absolute bin> <args>, values never on the command line', () => {
  const env = { PATH: process.env.PATH, HOME: '/home/hq', USER: 'hq', CLAUDE_CODE_OAUTH_TOKEN: 'tok-secret', FOO: 'bar', 'BASH_FUNC_x%%': '() {}', SUDO_USER: 'x', EMPTY: undefined };
  const w = asRunner(runAs(), fakeClaude, ['-p', '--model', 'opus'], env);
  assert.equal(w.bin, sudo);
  assert.deepEqual(w.args, ['-n', '-u', 'hq-runner', '--preserve-env=CLAUDE_CODE_OAUTH_TOKEN,FOO,PATH', '--', fakeClaude, '-p', '--model', 'opus']);
  assert.deepEqual(Object.keys(w.env).sort(), ['CLAUDE_CODE_OAUTH_TOKEN', 'FOO', 'PATH'], 'sudo gets exactly the variables it is told to keep');
  assert.ok(!w.args.join(' ').includes('tok-secret'), 'no value is on the command line');
  assert.equal(asRunner(runAs(), 'node', [], { PATH: process.env.PATH }).args[5], resolveBin('node'), 'a bare name becomes the absolute path sudo matches');
  assert.ok(!passesToRunner('HOME') && !passesToRunner('LOGNAME') && !passesToRunner('SUDO_UID') && passesToRunner('LANG'));
});

test('Claude through the runner: argv shape, exactly the allowed environment, cwd, and a wheel that opens as the runner', async () => {
  const record = join(dir, 'rec-ok.json');
  process.env.HQ_OWNER_TOKEN = 'owner-secret';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'claude-login';
  const before = calls().length;
  try {
    const t = claudeT('ok', record);
    const r = await claudeAdapter.start(opts(t), () => undefined).done;
    assert.equal(r.status, 'succeeded', String(r.error));
    assert.equal(r.handoff?.did, 'ran as the runner');
    assert.match(r.wheel?.value ?? '', /^sudo -u hq-runner -H bash -c '/, 'take the wheel as the runner, whose ~/.claude holds the session');

    const call = calls().slice(before)[0];
    assert.deepEqual(call.argv.slice(0, 3), ['-n', '-u', 'hq-runner']);
    assert.match(call.argv[3], /^--preserve-env=/);
    assert.equal(call.argv[4], '--');
    assert.equal(call.argv[5], fakeClaude);
    assert.equal(call.argv[6], '-p');
    assert.ok(call.argv.includes('--dangerously-skip-permissions'), 'the launch contract is unchanged');

    // What the adapter passes, minus who-you-are variables, is exactly what the CLI sees (plus sudo's own HOME, USER, LOGNAME).
    const allowed = Object.keys(teammateEnv(t, { CLAUDE_CODE_EFFORT_LEVEL: 'high' })).filter(passesToRunner).sort();
    assert.deepEqual(call.argv[3].slice('--preserve-env='.length).split(','), allowed);
    assert.deepEqual(call.envKeys, allowed, 'sudo itself is started with only those variables');
    const rec = JSON.parse(readFileSync(record, 'utf8')) as { env: Record<string, string>; cwd: string; stdin: string };
    assert.deepEqual(Object.keys(rec.env).sort(), [...allowed, 'HOME', 'LOGNAME', 'USER'].sort());
    assert.equal(rec.env.HOME, fakeHome, "the runner's own home, never the box's");
    assert.equal(rec.env.USER, 'hq-runner');
    assert.equal(rec.env.HQ_OWNER_TOKEN, undefined, 'box secrets stay out');
    assert.equal(rec.env.CLAUDE_CODE_OAUTH_TOKEN, 'claude-login', "Claude's own login passes through, by name");
    assert.equal(rec.env.CLAUDE_CODE_EFFORT_LEVEL, 'high');
    assert.equal(rec.cwd, dir);
    assert.equal(rec.stdin, 'Do it.');
  } finally {
    delete process.env.HQ_OWNER_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }
});

test('Grok CLI through the runner: the same sudo shape, the same environment rule', async () => {
  const record = join(dir, 'rec-grok.json');
  const before = calls().length;
  const t: TeammateConfig = { ...claudeT('ok', record), id: 'grok-cli', name: 'Grok Build', adapter: 'grok-cli', vendor: 'xai' };
  const r = await grokCliAdapter.start(opts(t, { model: 'grok-4.7' }), () => undefined).done;
  assert.equal(r.status, 'succeeded', String(r.error));
  const call = calls().slice(before)[0];
  assert.deepEqual(call.argv.slice(0, 3), ['-n', '-u', 'hq-runner']);
  assert.deepEqual(call.argv.slice(4, 9), ['--', fakeClaude, '-p', '-m', 'grok-4.7']);
  const allowed = Object.keys(teammateEnv(t)).filter(passesToRunner).sort();
  assert.deepEqual(call.envKeys, allowed);
  const rec = JSON.parse(readFileSync(record, 'utf8')) as { env: Record<string, string> };
  assert.deepEqual(Object.keys(rec.env).sort(), [...allowed, 'HOME', 'LOGNAME', 'USER'].sort());
});

test('Claude through the runner: Stop reaches the whole session through sudo, including what the CLI started', async () => {
  const record = join(dir, 'rec-hang.json');
  const before = calls().length;
  const h = claudeAdapter.start(opts(claudeT('hang', record)), () => undefined);
  const childFile = `${record}.child`;
  await waitFor('the fake CLI to start its child', () => existsSync(childFile));
  const grandchild = Number(readFileSync(childFile, 'utf8'));
  assert.ok(alive(grandchild));
  h.cancel();
  const r = await h.done;
  assert.equal(r.status, 'cancelled');
  // The fake sudo passes SIGTERM to the CLI only, like sudo without a terminal; the CLI's own child
  // goes only because the box asked the runner's pkill to stop the session.
  await waitFor('the grandchild to stop', () => !alive(grandchild), 4000);
  const stop = calls().slice(before).find(c => c.argv.includes(PKILL));
  assert.ok(stop, 'the box asked pkill, as the runner, to stop the session');
  assert.deepEqual(stop.argv, ['-n', '-u', 'hq-runner', '--', PKILL, '-TERM', '-s', String(h.pid)]);
});

test('Claude through the runner: the wall clock stops it the same way', async () => {
  const record = join(dir, 'rec-timeout.json');
  const r = await claudeAdapter.start(opts(claudeT('hang', record), { wallClockMs: 1500 }), () => undefined).done;
  assert.equal(r.status, 'timeout');
  const grandchild = Number(readFileSync(`${record}.child`, 'utf8'));
  await waitFor('the grandchild to stop', () => !alive(grandchild), 4000);
});

test('Claude through the runner: sudo turning it away is a hold (like a missing sign-in), never a failure of the work', async () => {
  writeFileSync(deny, '');
  try {
    const r = await claudeAdapter.start(opts(claudeT('ok', join(dir, 'rec-deny.json'))), () => undefined).done;
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'login: sudo: a password is required');
    assert.equal(r.login?.message, 'sudo: a password is required');
  } finally { rmSync(deny, { force: true }); }
});

test('self-check: passes when sudo starts the CLI as the runner, fails with sudo\'s words when it won\'t', async () => {
  const ok = await checkRunner(runAs(), [fakeClaude], null);
  assert.deepEqual(ok, { ok: true, message: '' });
  writeFileSync(deny, '');
  try {
    const no = await checkRunner(runAs(), [fakeClaude], null);
    assert.equal(no.ok, false);
    assert.equal(no.message, 'sudo: a password is required');
  } finally { rmSync(deny, { force: true }); }
  const missing = await checkRunner({ ...runAs(), sudo: join(dir, 'no-sudo') }, [fakeClaude], null);
  assert.equal(missing.ok, false);
  assert.match(missing.message, /isn't there/);
  const home = process.env.HOME;
  process.env.HOME = dir; // as if the CLI were installed in the box's own home
  try {
    const inHome = await checkRunner(runAs(), [fakeClaude], null);
    assert.equal(inHome.ok, false);
    assert.match(inHome.message, /in the box's own home, which hq-runner can't use/);
  } finally { process.env.HOME = home; }
  const noGroup = await checkRunner({ ...runAs(), group: 'hq-no-such-group-xyz' }, [fakeClaude], null);
  assert.equal(noGroup.ok, false);
  assert.match(noGroup.message, /group hq-no-such-group-xyz doesn't exist/);
});

test('engine: a failed self-check holds the runner\'s work with one calm alarm; Resume after the fix lets it run through sudo', async () => {
  const root = join(dir, 'engine');
  const repo = join(root, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const sh = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  sh('config', 'user.name', 'Test');
  sh('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'init');

  const mock: TeammateConfig = {
    id: 'mock', name: 'Practice teammate', adapter: 'mock', enabled: true, vendor: 'other', good_at: 'practice',
    models: ['mock'], default_model: 'mock', default_effort: 'high', max_parallel: 2, run_as: 'hq-runner',
  };
  const gid = process.getgid!();
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    data_dir: join(root, 'data'),
    planner: { teammate: 'mock', model: 'mock', effort: 'high' },
    reviewer: { teammate: 'mock', model: 'mock', effort: 'high', money_model: 'mock', money_effort: 'xhigh' },
    plan_autostart_seconds: 3600,
    runner: { user: '', sudo, group: String(gid), pkill: PKILL },
    teammates: [mock],
  };
  const secrets: Secrets = {
    ownerToken: null, grokbotWebhookUrl: null, grokbotToken: null, grokApiKey: null, grokApiBase: 'http://grok.invalid',
    telegramBotToken: null, telegramChatId: null, githubToken: null, githubWebhookSecret: null, mcpTokens: {},
  };
  const store = new Store(settings.data_dir);
  const hq: Hq = { settings, secrets, store, bus: new Bus(store) };
  store.upsertProject({ id: 'demo', name: 'Demo', repo_path: repo, default_branch: 'main', checks: ['test -f MOCK_NOTES.md'], merge: 'owner', brief: 'A practice project.' });
  writeFileSync(deny, '');
  const home = process.env.HOME;
  process.env.HOME = fakeHome; // wherever git lives here, it isn't in "the box's home"
  const engine = new Engine(hq, { tickMs: 200, loginRecheckMs: 150 });
  const alarms = (): number => store.listEvents({ limit: 500 }).filter(e => e.type === 'runner.unavailable').length;
  const openCard = (id: number, kind: Decision['kind']): Decision | undefined => store.listDecisions({ status: 'open', item_id: id }).find(d => d.kind === kind);
  try {
    engine.start();
    await waitFor('the alarm', () => alarms() === 1);
    const alarm = store.listEvents({ limit: 500 }).find(e => e.type === 'runner.unavailable')!;
    assert.equal(alarm.importance, 'alarm');
    assert.match(alarm.summary, /can't start Practice teammate as hq-runner/);
    assert.match(alarm.summary, /Why: sudo: a password is required/);
    assert.match(alarm.summary, /ALL=\(hq-runner\) NOPASSWD:SETENV: .*\/git, .*pkill/, 'it names the sudoers line');

    const item = engine.ask('Add a practice note', { source: 'owner', project_id: 'demo' });
    const plan = await waitFor('plan card', () => openCard(item.id, 'plan'));
    engine.answer(plan.id, 'go', null, 'desk');
    await new Promise(r => setTimeout(r, 800)); // several ticks and rechecks
    assert.equal(store.getItem(item.id)!.state, 'queued', 'the work waits');
    assert.equal(store.listRuns({ item_id: item.id }).length, 0, 'nothing ran as the box instead');
    engine.control('resume', 'owner'); // still refused: no second alarm
    await new Promise(r => setTimeout(r, 300));
    assert.equal(alarms(), 1, 'one alarm per hold, not per check');
    assert.match(engine.board().waiting.find(c => c.id === item.id)?.waiting_on ?? '', /can't start Practice teammate as hq-runner/);

    rmSync(deny);
    const before = calls().length;
    engine.control('resume', 'owner');
    await waitFor('the hold to clear', () => store.listEvents({ limit: 500 }).some(e => e.type === 'runner.ok'));
    await waitFor('merge card', () => openCard(item.id, 'merge'));
    const gitCalls = calls().slice(before).filter(c => c.argv.at(-1)?.startsWith('Practice change') || c.argv.includes('add'));
    assert.ok(gitCalls.length >= 2, 'the practice teammate committed through sudo');
    assert.deepEqual(gitCalls[0].argv.slice(0, 3), ['-n', '-u', 'hq-runner']);
    const run = store.listRuns({ item_id: item.id }).find(r => r.role === 'builder')!;
    assert.equal(run.status, 'succeeded');
    assert.equal(alarms(), 1);

    // The box's own files stay its own; what the runner needs is shared with the group.
    const mode = (p: string): number => statSync(p).mode & 0o7777;
    assert.equal(mode(join(settings.data_dir, 'hq.db')), 0o600);
    assert.equal(mode(settings.data_dir), 0o710);
    assert.equal(mode(join(settings.data_dir, 'runs')), 0o710);
    assert.equal(mode(join(settings.data_dir, 'worktrees')), 0o2770);
    assert.equal(mode(run.log_path!), 0o600, "a run's log is the box's alone");
    const wt = store.getItem(item.id)!.worktree!;
    assert.equal(mode(wt) & 0o2070, 0o2070, 'the worktree is the group\'s to change');
    assert.equal(mode(join(wt, 'README.md')) & 0o067, 0o060);
    assert.equal(statSync(wt).gid, gid);
    assert.equal(sh('config', 'core.sharedRepository').trim(), 'group', 'new git objects are made for the group');
    assert.equal(mode(join(repo, '.git', 'hooks')) & 0o020, 0, "the runner can't write a hook that would run as the box");
  } finally {
    engine.stop();
    process.env.HOME = home;
    rmSync(deny, { force: true });
  }
});
