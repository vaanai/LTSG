// Rebuilding the desk before the box starts, when its sources changed since the
// last build (after the box merged a change to itself, or after a pull). Run by
// scripts/prestart.ts from the systemd unit's ExecStartPre.
//
// It must never keep the box from starting: every step has a time limit, a
// failed build leaves the old desk/dist exactly as it was (the new one is built
// beside it and swapped in only when it's complete), and the outcome is written
// to <data_dir>/desk-build.json so the box can say so on the timeline.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DeskBuildStatus {
  ok: boolean;
  built: boolean;      // false when nothing had changed
  at: string;
  reason: string;      // plain words: why it built, or what went wrong
  output: string;      // the last part of the failing step's output
}

export interface StepResult { ok: boolean; output: string }
export type Step = (cmd: string, args: string[], cwd: string, timeoutMs: number) => StepResult;

// Sources whose changes mean the desk needs a new build.
const SOURCES = ['src', 'public', 'index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json'];

function newestMtime(path: string): number {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const name of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, name)));
  return newest;
}

// Why the desk needs building, or null when dist is current.
export function deskStale(deskDir: string): string | null {
  const index = join(deskDir, 'dist', 'index.html');
  if (!existsSync(index)) return 'there is no built desk yet';
  const built = statSync(index).mtimeMs;
  for (const s of SOURCES) if (newestMtime(join(deskDir, s)) > built) return `desk/${s} changed since the last build`;
  return null;
}

// Packages need (re)installing when they're missing or the lock file is newer than the install.
function depsStale(deskDir: string): boolean {
  const marker = join(deskDir, 'node_modules', '.package-lock.json');
  if (!existsSync(marker)) return true;
  const lock = join(deskDir, 'package-lock.json');
  return existsSync(lock) && statSync(lock).mtimeMs > statSync(marker).mtimeMs;
}

export const runStep: Step = (cmd, args, cwd, timeoutMs) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`;
  return { ok: r.status === 0 && !r.error, output: output.slice(-4000) };
};

export function prepareDesk(deskDir: string, statusFile: string, step: Step = runStep): DeskBuildStatus {
  const at = new Date().toISOString();
  const write = (s: DeskBuildStatus): DeskBuildStatus => {
    try { mkdirSync(join(statusFile, '..'), { recursive: true }); writeFileSync(statusFile, JSON.stringify(s, null, 2)); } catch { /* the build result still stands */ }
    return s;
  };
  if (!existsSync(join(deskDir, 'package.json'))) return { ok: true, built: false, at, reason: 'no desk here', output: '' };
  const why = deskStale(deskDir);
  if (!why) return { ok: true, built: false, at, reason: 'the desk is current', output: '' };

  const next = join(deskDir, 'dist.next');
  const fail = (what: string, out: StepResult): DeskBuildStatus => {
    rmSync(next, { recursive: true, force: true });
    return write({ ok: false, built: false, at, reason: `${why}, but ${what} failed, so the previous desk stays`, output: out.output });
  };
  if (depsStale(deskDir)) {
    // NODE_ENV=production would leave out the build tools, which are dev dependencies.
    const out = step('npm', ['ci', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'], deskDir, 240_000);
    if (!out.ok) return fail('installing its packages', out);
  }
  const bin = (name: string): string => join(deskDir, 'node_modules', '.bin', name);
  const types = step(bin('tsc'), ['--noEmit'], deskDir, 120_000);
  if (!types.ok) return fail('its typecheck', types);
  const build = step(bin('vite'), ['build', '--outDir', 'dist.next', '--emptyOutDir'], deskDir, 180_000);
  if (!build.ok || !existsSync(join(next, 'index.html'))) return fail('its build', build);

  // Swap in the new build; the old one goes only once the new one is in place.
  const dist = join(deskDir, 'dist');
  const old = join(deskDir, 'dist.old');
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dist)) renameSync(dist, old);
  renameSync(next, dist);
  rmSync(old, { recursive: true, force: true });
  return write({ ok: true, built: true, at, reason: why, output: '' });
}

export function readDeskBuild(statusFile: string): DeskBuildStatus | null {
  try { return JSON.parse(readFileSync(statusFile, 'utf8')) as DeskBuildStatus; } catch { return null; }
}
