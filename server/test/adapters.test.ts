// Adapter tests against a fake `claude` binary: a small script that records
// how it was started and prints a recorded-style stream-json transcript. This
// proves the argv, the environment, the line-by-line parsing (lines split
// across writes, a multibyte character split across chunks, a 200 KB tool
// result), the handoff read from the final result, and that stopping a run
// stops everything it started. The real `claude` is never run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAdapter } from '../src/adapters/claude.ts';
import { runProc } from '../src/adapters/proc.ts';
import type { StartOpts, Progress } from '../src/adapters/types.ts';
import type { TeammateConfig } from '../src/config.ts';
import type { Item, Project, Run } from '../src/types.ts';

let dir: string;
let fake: string;

const FAKE = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', async () => {
  writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin: input, env: process.env, cwd: process.cwd() }));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const w = s => process.stdout.write(s);
  const sid = 'sess-fake-1';
  const line = o => JSON.stringify(o) + '\\n';
  const init = line({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5', permissionMode: 'bypassPermissions', cwd: process.cwd(),
    tools: ['Bash', 'Read'], mcp_servers: [{ name: 'hq', status: 'connected' }], claude_code_version: '2.1.352', apiKeySource: 'none', slash_commands: ['x'] });
  w(init.slice(0, 20)); await sleep(30); w(init.slice(20));
  w(line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1766000000, rateLimitType: 'five_hour' }, session_id: sid }));
  w(line({ type: 'assistant', session_id: sid, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }));
  w(line({ type: 'user', session_id: sid, message: { content: [{ type: 'tool_result', content: 'x'.repeat(200000) }] } }));
  if (process.env.FAKE_MODE === 'hang') {
    const c = spawn('sleep', ['300'], { stdio: 'ignore' });
    writeFileSync(process.env.FAKE_RECORD + '.child', String(c.pid));
    setInterval(() => {}, 1000);
    return;
  }
  const final = 'Done, ünïcödé ✓.\\n\\\`\\\`\\\`handoff\\n{"did":"made it","evidence":"tests pass","not_done":"","unsure":"","next":"merge","review_wanted":true}\\n\\\`\\\`\\\`';
  w(line({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: final }] } }));
  const b = Buffer.from(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: final, session_id: sid, total_cost_usd: 0.5, permission_denials: [], terminal_reason: 'completed' }));
  const cut = b.indexOf(Buffer.from('ü')) + 1;
  process.stdout.write(b.subarray(0, cut)); await sleep(20); process.stdout.write(b.subarray(cut));
  if (process.env.FAKE_MODE === 'orphan') {
    // A leftover process still holding the run's output open after the CLI exits.
    const c = spawn('sleep', ['300'], { stdio: ['ignore', 'inherit', 'inherit'] });
    writeFileSync(process.env.FAKE_RECORD + '.child', String(c.pid));
    process.exit(0);
  }
});
`;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hq-adapters-'));
  fake = join(dir, 'claude');
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function teammate(mode: string, record: string): TeammateConfig {
  return {
    id: 'claude', name: 'Claude Code', adapter: 'claude', enabled: true, vendor: 'anthropic', good_at: '', models: ['opus'],
    default_model: 'opus', default_effort: 'high', max_parallel: 1, bin: fake, env: { FAKE_RECORD: record, FAKE_MODE: mode },
  };
}

function opts(t: TeammateConfig, extra: Partial<StartOpts> = {}): StartOpts {
  return {
    run: { id: 1 } as Run, item: { id: 1 } as Item, project: { id: 'p' } as Project, teammate: t,
    prompt: 'Do the thing.\nSecond line.', system: 'How this company works.', cwd: dir, model: 'opus', effort: 'xhigh',
    resumeSessionId: 'sess-old', mcpConfigPath: join(dir, 'mcp.json'), logPath: join(dir, `run-${Math.random()}`, 'output.log'), wallClockMs: 60_000, ...extra,
  };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('Claude adapter: argv, environment and a whole stream-json run, end to end', async () => {
  const record = join(dir, 'rec-ok.json');
  process.env.HQ_OWNER_TOKEN = 'owner-secret';
  process.env.CLAUDECODE = '1';
  const progress: Progress[] = [];
  try {
    const h = claudeAdapter.start(opts(teammate('ok', record)), p => progress.push(p));
    const r = await h.done;
    assert.equal(r.status, 'succeeded', String(r.error));
    assert.equal(r.session_id, 'sess-fake-1');
    assert.equal(r.ran_as?.model, 'claude-opus-5-5');
    assert.equal(r.ran_as?.permission_mode, 'bypassPermissions');
    assert.deepEqual(r.ran_as?.warnings, []);
    assert.equal(r.cost_usd, 0.5);
    assert.equal(r.turns, 3);
    assert.equal(r.handoff?.did, 'made it');
    assert.equal(r.handoff?.review_wanted, true);
    assert.match(r.result_text ?? '', /ünïcödé ✓/, 'a character split across chunks survives');
    assert.equal(r.wheel?.value, `cd ${dir} && claude --resume sess-fake-1`);
    assert.ok(progress.some(p => p.ran_as && p.session_id === 'sess-fake-1' && p.wheel), 'the init line carries the session, proof and wheel');
    assert.ok(progress.some(p => p.line === 'Bash npm test'));

    const rec = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; stdin: string; env: Record<string, string>; cwd: string };
    const a = rec.argv;
    const val = (flag: string): string | undefined => { const i = a.indexOf(flag); return i >= 0 ? a[i + 1] : undefined; };
    assert.equal(a[0], '-p');
    assert.equal(val('--model'), 'opus');
    assert.equal(val('--effort'), 'xhigh');
    assert.equal(val('--output-format'), 'stream-json');
    assert.ok(a.includes('--verbose'));
    assert.equal(val('--setting-sources'), 'user,project,local');
    assert.equal(val('--append-system-prompt'), 'How this company works.');
    assert.equal(val('--resume'), 'sess-old');
    assert.ok(a.includes('--dangerously-skip-permissions'));
    assert.equal(a.at(-2), '--mcp-config', 'the variadic --mcp-config goes last');
    assert.equal(a.at(-1), join(dir, 'mcp.json'));
    assert.ok(!a.includes('--bare'));
    assert.equal(rec.stdin, 'Do the thing.\nSecond line.', 'the prompt goes in on stdin, not argv');
    assert.equal(rec.env.CLAUDE_CODE_EFFORT_LEVEL, 'xhigh');
    assert.equal(rec.env.HQ_OWNER_TOKEN, undefined, 'box secrets are kept out');
    assert.equal(rec.env.CLAUDECODE, undefined, 'a nested-session marker is kept out');
    assert.equal(rec.cwd, dir);
  } finally {
    delete process.env.HQ_OWNER_TOKEN;
    delete process.env.CLAUDECODE;
  }
});

test('Claude adapter: a long system text goes through a file', async () => {
  const record = join(dir, 'rec-sys.json');
  const r = await claudeAdapter.start(opts(teammate('ok', record), { system: 'x'.repeat(70_000), resumeSessionId: undefined }), () => undefined).done;
  assert.equal(r.status, 'succeeded');
  const a = (JSON.parse(readFileSync(record, 'utf8')) as { argv: string[] }).argv;
  const f = a[a.indexOf('--append-system-prompt-file') + 1];
  assert.ok(f && existsSync(f));
  assert.ok(!a.includes('--append-system-prompt'));
  assert.ok(!a.includes('--resume'));
});

test('Claude adapter: stopping a run stops its whole process group', async () => {
  const record = join(dir, 'rec-hang.json');
  const h = claudeAdapter.start(opts(teammate('hang', record)), () => undefined);
  const childFile = `${record}.child`;
  const end = Date.now() + 10_000;
  while (!existsSync(childFile) && Date.now() < end) await new Promise(r => setTimeout(r, 20));
  const grandchild = Number(readFileSync(childFile, 'utf8'));
  assert.ok(alive(grandchild));
  h.cancel();
  const r = await h.done;
  assert.equal(r.status, 'cancelled');
  assert.equal(r.session_id, 'sess-fake-1', 'the session seen before the stop is kept for a warm retry');
  const gone = Date.now() + 5000;
  while (alive(grandchild) && Date.now() < gone) await new Promise(r2 => setTimeout(r2, 20));
  assert.ok(!alive(grandchild), 'the teammate\'s own children stop too');
});

test('Claude adapter: a finished run is not held open by a leftover process', async () => {
  const record = join(dir, 'rec-orphan.json');
  const started = Date.now();
  const r = await claudeAdapter.start(opts(teammate('orphan', record)), () => undefined).done;
  assert.equal(r.status, 'succeeded', String(r.error));
  assert.equal(r.handoff?.did, 'made it');
  assert.ok(Date.now() - started < 20_000, 'the run ends soon after the CLI exits');
  const grandchild = Number(readFileSync(`${record}.child`, 'utf8'));
  const gone = Date.now() + 5000;
  while (alive(grandchild) && Date.now() < gone) await new Promise(r2 => setTimeout(r2, 20));
  assert.ok(!alive(grandchild), 'what the run left behind is stopped');
});

test('Claude adapter: the wall clock stops a run and says where it got to', async () => {
  const record = join(dir, 'rec-timeout.json');
  const r = await claudeAdapter.start(opts(teammate('hang', record), { wallClockMs: 1500 }), () => undefined).done;
  assert.equal(r.status, 'timeout');
  assert.match(r.error ?? '', /^Unfinished after/);
});

test('runProc: a missing binary is a clear error, not a hang', async () => {
  const p = runProc({ bin: join(dir, 'nope'), args: [], cwd: dir, env: process.env, logPath: join(dir, 'missing-bin.log'), wallClockMs: 5000, onLine: () => undefined });
  const out = await p.done;
  assert.match(out.spawnError ?? '', /ENOENT/);
});

test('Grok cloud adapter: polls with no change of status still count as signs of life', async () => {
  const { createGrokCloudAdapter } = await import('../src/adapters/grok-cloud.ts');
  let polls = 0;
  const fakeFetch = (async (url: string | URL | Request) => {
    const body = String(url).endsWith('/v1/agents') ? { id: 'ag', status: 'RUNNING' } : { id: 'ag', status: ++polls < 6 ? 'RUNNING' : 'FINISHED', summary: 'ok' };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const a = createGrokCloudAdapter({ apiKey: 'k', apiBase: 'https://api.example', fetch: fakeFetch, pollMs: 2 });
  let calls = 0;
  const r = await a.start({
    run: { id: 1 } as Run, item: { id: 1 } as Item, project: { default_branch: 'main' } as Project, teammate: { id: 'grok-cloud', models: [] } as unknown as TeammateConfig,
    prompt: 'p', system: '', cwd: null, model: 'grok-4.7', effort: 'high', logPath: join(dir, 'gc.log'), wallClockMs: 60_000,
  }, () => { calls++; }).done;
  assert.equal(r.status, 'succeeded');
  assert.ok(calls >= polls, `every poll reports progress (${calls} for ${polls} polls)`);
});

test('Claude stream: a tool call still working is not quiet, until it answers', async () => {
  const { ClaudeStream } = await import('../src/adapters/claude.ts');
  const s = new ClaudeStream('opus', 'high', 'bypassPermissions');
  assert.equal(s.working(), false);
  s.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }] } }));
  assert.equal(s.working(), true, 'a long command prints nothing while it runs');
  assert.equal(s.working(Date.now() + 3 * 3600_000), false, 'but not forever');
  s.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }));
  assert.equal(s.working(), false);
});
