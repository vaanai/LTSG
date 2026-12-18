// Shared plumbing for teammates that run as a local process: a clean
// environment, its own process group (so a cancel stops everything it
// started), line-by-line output, a raw log, and a wall-clock guard.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TeammateConfig } from '../config.ts';
import type { RunAs } from './runas.ts';
import { asRunner, stopAsRunner } from './runas.ts';

// The box's own secrets never reach a teammate unless its config passes one through.
const BOX_SECRETS = [
  'HQ_OWNER_TOKEN', 'GROKBOT_WEBHOOK_URL', 'GROKBOT_TOKEN', 'GROK_API_KEY', 'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET',
];
// Set when the box itself runs inside a Claude Code session; a nested CLI would think it's a child.
const NESTING = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'];

export function teammateEnv(t: TeammateConfig, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const keep = new Set(t.pass_env ?? []);
  for (const k of Object.keys(env)) {
    if (keep.has(k)) continue;
    if (isBoxSecret(k) || NESTING.includes(k)) delete env[k];
  }
  return { ...env, ...(t.env ?? {}), ...extra };
}

export function isBoxSecret(name: string): boolean {
  return BOX_SECRETS.includes(name) || name.startsWith('HQ_MCP_TOKEN_');
}

// The box's environment without its secrets, for anything that runs code the
// team wrote (checks, git hooks). `keep` names any that must stay.
export function withoutSecrets(env: NodeJS.ProcessEnv = process.env, keep: string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of Object.keys(out)) if (isBoxSecret(k) && !keep.includes(k)) delete out[k];
  return out;
}

// Quotes a value for a command the owner copies into a shell.
export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

// Keeps the last `max` characters of a stream.
export class Tail {
  private buf = '';
  private max: number;
  constructor(max = 8192) { this.max = max; }
  push(s: string): void {
    this.buf += s;
    if (this.buf.length > this.max * 2) this.buf = this.buf.slice(-this.max);
  }
  toString(): string { return this.buf.slice(-this.max); }
}

export interface ProcOpts {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  logPath: string;
  wallClockMs: number;
  onLine: (line: string) => void;
  // Start it as another user through sudo (see runas.ts). Null: the box's own user.
  runAs?: RunAs | null;
}

export interface ProcOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  timedOut: boolean;
  cancelled: boolean;
  spawnError: string | null;
}

export interface Proc {
  child: ChildProcess;
  cancel(): void;
  done: Promise<ProcOutcome>;
}

// How long output may stay open after the CLI itself exits.
const EXIT_GRACE_MS = 3000;

export function runProc(o: ProcOpts): Proc {
  mkdirSync(dirname(o.logPath), { recursive: true });
  // With a runner, the run's log is the box's alone (the runner can pass through the run's folder).
  const log = createWriteStream(o.logPath, o.runAs ? { flags: 'a', mode: 0o600 } : { flags: 'a' });
  const stderr = new Tail(4096);
  let timedOut = false;
  let cancelled = false;
  let spawnError: string | null = null;

  const cmd = o.runAs ? asRunner(o.runAs, o.bin, o.args, o.env) : { bin: o.bin, args: o.args, env: o.env };
  // Its own session (detached), so a stop reaches everything it started.
  const child = spawn(cmd.bin, cmd.args, { cwd: o.cwd, env: cmd.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });

  let settled = false;
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  // The whole group, even when the CLI itself has already exited: what it started
  // may still be running (and holding its output open). Through a runner, the
  // processes belong to another user: sudo passes the signal on, and the runner's
  // own pkill stops the rest of the session.
  const killGroup = (): void => {
    if (!child.pid || settled) return;
    const pid = child.pid;
    if (o.runAs) stopAsRunner(o.runAs, pid, 'TERM', running());
    else { try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ } }
    const hard = setTimeout(() => {
      if (o.runAs) stopAsRunner(o.runAs, pid, 'KILL', running());
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    }, 5000);
    hard.unref();
  };

  let pending = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    log.write(chunk);
    // Only the new chunk is searched, so one very long line costs no more than its length.
    if (!chunk.includes('\n')) { pending += chunk; return; }
    const parts = (pending + chunk).split('\n');
    pending = parts.pop() ?? '';
    for (const p of parts) {
      const line = p.trim();
      if (line) safeLine(o.onLine, line);
    }
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr.push(chunk); log.write(chunk); });
  child.stdin!.on('error', () => { /* the process may exit before reading everything */ });
  child.stdin!.end(o.stdin ?? '');

  const guard = setTimeout(() => { timedOut = true; killGroup(); }, o.wallClockMs);
  guard.unref();

  const done = new Promise<ProcOutcome>(resolveDone => {
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (pending.trim()) safeLine(o.onLine, pending.trim());
      log.end();
      resolveDone({ code, signal, stderrTail: stderr.toString(), timedOut, cancelled, spawnError });
    };
    child.on('error', err => { spawnError = err.message; finish(null, null); });
    child.on('close', (code, signal) => finish(code, signal));
    // The CLI exited but something it left behind still holds its output open:
    // give the last lines a moment, then stop the leftovers so the run can end.
    child.on('exit', (code, signal) => {
      const t = setTimeout(() => {
        if (settled) return;
        killGroup();
        child.stdout?.destroy();
        child.stderr?.destroy();
        setTimeout(() => finish(code, signal), 200).unref();
      }, EXIT_GRACE_MS);
      t.unref();
    });
  });

  return { child, cancel: () => { cancelled = true; killGroup(); }, done };
}

function safeLine(fn: (l: string) => void, line: string): void {
  try { fn(line); } catch { /* a bad line never takes down a run */ }
}

export function oneLine(s: string, max = 140): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// The few words that say what a tool call is doing: a path, a command, a pattern.
export function describeInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  for (const k of ['file_path', 'path', 'command', 'pattern', 'url', 'query', 'description', 'prompt']) {
    if (typeof i[k] === 'string' && i[k]) return oneLine(String(i[k]), 90);
  }
  return '';
}

// Does the model that loaded match the one asked for? Aliases match full names
// ("opus" matches "claude-opus-5-5"; "fable" matches "claude-fable-5-2[1m]").
export function modelMatches(requested: string, loaded: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/\[.*?\]/g, '').trim();
  const r = norm(requested);
  const l = norm(loaded);
  if (!r || !l) return true;
  if (r === l || l.startsWith(r) || r.startsWith(l)) return true;
  const parts = l.split(/[-_.\s/]+/);
  if (parts.includes(r)) return true;
  // "claude-opus-5-5" asked, "opus-5-5" loaded or the reverse
  return norm(r.replace(/^claude-/, '')) === norm(l.replace(/^claude-/, ''));
}
