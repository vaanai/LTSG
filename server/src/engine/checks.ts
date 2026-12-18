// Runs a project's checks in a worktree, one after another, stopping at the
// first that fails. The results are information for the team (and the reason
// for a retry), with the output tail kept so the next attempt can read it.
import { spawn } from 'node:child_process';
import { withoutSecrets } from '../adapters/proc.ts';
import { asRunner, stopAsRunner, sudoRefusal } from '../adapters/runas.ts';
import type { RunAs } from '../adapters/runas.ts';

// `refused`: sudo turned the check away before it ran (the runner isn't set up for it),
// so the result says nothing about the work.
export interface CheckResult { cmd: string; ok: boolean; exit: number | null; output_tail: string; seconds: number; refused?: string }
export interface ChecksOutcome { passed: boolean; results: CheckResult[]; note?: string; refused?: string }

// With a runner, each check runs as `sudo -n -u <user> --preserve-env=<names> -- <shell> -lc <cmd>`.
export type ChecksAs = RunAs & { shell: string };

const TAIL = 8192;

export function runOne(cmd: string, cwd: string, timeoutMs: number, as: ChecksAs | null = null): Promise<CheckResult> {
  const started = Date.now();
  return new Promise(resolveCheck => {
    let out = '';
    let timedOut = false;
    // Checks run code the team wrote, so none of the box's secrets go with them.
    const env: NodeJS.ProcessEnv = { ...withoutSecrets(process.env), CI: '1' };
    for (const k of Object.keys(env)) if (/^(HQ_|GROK|TELEGRAM_)/.test(k)) delete env[k];
    const w = as ? asRunner(as, as.shell, ['-lc', cmd], env) : { bin: 'bash', args: ['-lc', cmd], env };
    let alive = true;
    const child = spawn(w.bin, w.args, { cwd, env: w.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (c: Buffer): void => { out += c.toString('utf8'); if (out.length > TAIL * 4) out = out.slice(-TAIL); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      // As the runner, the box can't signal its processes: sudo passes the signal on, pkill gets the rest.
      if (as && child.pid) stopAsRunner(as, child.pid, 'KILL', alive);
      else { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }
    }, timeoutMs);
    timer.unref();
    const end = (code: number | null, err?: string): void => {
      alive = false;
      clearTimeout(timer);
      const tail = (out + (err ? `\n${err}` : '') + (timedOut ? `\n(stopped after ${Math.round(timeoutMs / 60000)} min)` : '')).slice(-TAIL);
      // sudo's own refusal comes first in the output, before the check could print anything.
      const refused = as && code !== 0 ? sudoRefusal(out.split('\n').slice(0, 3).join('\n')) : null;
      resolveCheck({ cmd, ok: code === 0 && !timedOut, exit: code, output_tail: tail, seconds: Math.round((Date.now() - started) / 100) / 10, ...(refused ? { refused } : {}) });
    };
    child.on('error', e => end(null, e.message));
    child.on('close', code => end(code));
  });
}

export async function runChecks(cmds: string[], cwd: string, timeoutMs = 30 * 60_000, as: ChecksAs | null = null): Promise<ChecksOutcome> {
  if (!cmds.length) return { passed: true, results: [], note: 'no checks set up for this project' };
  const results: CheckResult[] = [];
  for (const cmd of cmds) {
    const r = await runOne(cmd, cwd, timeoutMs, as);
    results.push(r);
    if (r.refused) return { passed: false, results, refused: r.refused };
    if (!r.ok) return { passed: false, results };
  }
  return { passed: true, results };
}

// One short paragraph a teammate (or the owner) can read.
export function describeChecks(c: ChecksOutcome): string {
  if (c.note && !c.results.length) return c.note;
  return c.results.map(r => `${r.ok ? 'passed' : 'FAILED'}: ${r.cmd} (${r.seconds}s${r.ok ? '' : `, exit ${r.exit}`})`).join('\n');
}

export function failureOutput(c: ChecksOutcome): string {
  const bad = c.results.find(r => !r.ok);
  return bad ? `$ ${bad.cmd}\n(exit ${bad.exit})\n${bad.output_tail}` : '';
}

// ---- checks the builder can change ----
// The checks run in the builder's own worktree, so a change to a test (or to the
// scripts and config the checks run) can make a pass mean less. Nothing stops
// that, on purpose: sometimes the tests should change. It's pointed out instead,
// on the merge card, on the item and to the reviewer.

const TEST_DIR = /(^|\/)(test|tests|__tests__|spec|specs|e2e|testdata|fixtures)\//i;
const TEST_FILE = /(\.|_)(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$|_test\.go$|(^|\/)conftest\.py$/i;
const CI = /^(\.github\/workflows\/|\.gitlab-ci\.yml$|\.circleci\/|Jenkinsfile$|azure-pipelines\.yml$|\.travis\.yml$|\.buildkite\/|\.woodpecker)/;
const RUNNER_CONFIG = /(^|\/)(jest|vitest|playwright|cypress|karma|mocha|ava|babel|tsup)\.config\.[a-z]+$|(^|\/)\.mocharc[^/]*$|(^|\/)tsconfig[^/]*\.json$|(^|\/)(eslint\.config\.[a-z]+|\.eslintrc[^/]*)$|(^|\/)(pytest\.ini|tox\.ini|noxfile\.py)$/i;

// Words in a check command that look like a path or a glob: "server/test/*.test.ts", "scripts/check.sh".
function pathTokens(cmds: string[]): string[] {
  const out: string[] = [];
  for (const cmd of cmds) {
    for (let tok of cmd.split(/[\s;&|()<>]+/)) {
      tok = tok.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
      if (!tok || tok.startsWith('-') || tok.includes('=') || /^[a-z][\w-]*:\/\//i.test(tok)) continue;
      if (tok.includes('/') || /\.[a-z0-9]{1,5}$/i.test(tok)) out.push(tok.replace(/\/$/, ''));
    }
  }
  return out;
}

function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export interface CheckEdit { path: string; why: string }

// Which of the changed files the checks lean on. `scriptsChanged(path)` says whether
// a changed package.json changed its "scripts" (what `npm test` and friends run).
export function checkEdits(checks: string[], changed: string[], scriptsChanged: (path: string) => boolean = () => true): CheckEdit[] {
  const tokens = pathTokens(checks);
  const out: CheckEdit[] = [];
  for (const path of changed) {
    const named = tokens.find(t => (/[*?]/.test(t) ? globToRegex(t).test(path) : path === t || path.startsWith(`${t}/`)));
    let why: string | null = null;
    if (named) why = `the checks name it: ${named}`;
    else if (/(^|\/)package\.json$/.test(path)) why = scriptsChanged(path) ? 'its scripts changed (what npm test and friends run)' : null;
    else if (CI.test(path)) why = 'CI config';
    else if (RUNNER_CONFIG.test(path)) why = 'test, type or lint config';
    else if (TEST_FILE.test(path) || TEST_DIR.test(path)) why = 'a test';
    if (why) out.push({ path, why });
  }
  return out;
}

// One plain sentence for the card and the item.
export function describeCheckEdits(edits: CheckEdit[], max = 8): string {
  if (!edits.length) return '';
  const shown = edits.slice(0, max).map(e => `${e.path} (${e.why})`).join(', ');
  return `This change edits the tests the checks run: ${shown}${edits.length > max ? `, and ${edits.length - max} more` : ''}. A pass here partly checks itself, so look at what changed in them.`;
}
