// Runs a project's checks in a worktree, one after another, stopping at the
// first that fails. The results are information for the team (and the reason
// for a retry), with the output tail kept so the next attempt can read it.
import { spawn } from 'node:child_process';
import { withoutSecrets } from '../adapters/proc.ts';

export interface CheckResult { cmd: string; ok: boolean; exit: number | null; output_tail: string; seconds: number }
export interface ChecksOutcome { passed: boolean; results: CheckResult[]; note?: string }

const TAIL = 8192;

export function runOne(cmd: string, cwd: string, timeoutMs: number): Promise<CheckResult> {
  const started = Date.now();
  return new Promise(resolveCheck => {
    let out = '';
    let timedOut = false;
    // Checks run code the team wrote, so none of the box's secrets go with them.
    const env: NodeJS.ProcessEnv = { ...withoutSecrets(process.env), CI: '1' };
    for (const k of Object.keys(env)) if (/^(HQ_|GROK|TELEGRAM_)/.test(k)) delete env[k];
    const child = spawn('bash', ['-lc', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (c: Buffer): void => { out += c.toString('utf8'); if (out.length > TAIL * 4) out = out.slice(-TAIL); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
    }, timeoutMs);
    timer.unref();
    const end = (code: number | null, err?: string): void => {
      clearTimeout(timer);
      const tail = (out + (err ? `\n${err}` : '') + (timedOut ? `\n(stopped after ${Math.round(timeoutMs / 60000)} min)` : '')).slice(-TAIL);
      resolveCheck({ cmd, ok: code === 0 && !timedOut, exit: code, output_tail: tail, seconds: Math.round((Date.now() - started) / 100) / 10 });
    };
    child.on('error', e => end(null, e.message));
    child.on('close', code => end(code));
  });
}

export async function runChecks(cmds: string[], cwd: string, timeoutMs = 30 * 60_000): Promise<ChecksOutcome> {
  if (!cmds.length) return { passed: true, results: [], note: 'no checks set up for this project' };
  const results: CheckResult[] = [];
  for (const cmd of cmds) {
    const r = await runOne(cmd, cwd, timeoutMs);
    results.push(r);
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
