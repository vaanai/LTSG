// Running teammates as a separate user (opt-in: `runner` in settings, or a
// teammate's own `run_as`). The box stays the `hq` user and keeps its secrets,
// database and push key to itself; a teammate's CLI starts as, say, `hq-runner`
// through `sudo -n -u hq-runner --preserve-env=<names> -- <bin> <args>`, and can
// reach only what the shared group (`hq-work`) is given: its worktree and the
// few per-run files it reads. Git, checks and merges stay with the box.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { accessSync, chmodSync, chownSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve, dirname } from 'node:path';
import type { Settings, TeammateConfig } from '../config.ts';

export interface RunAs {
  user: string;   // who the teammate runs as
  sudo: string;   // absolute path to sudo
  group: string;  // the group the box and the runner share ("" = leave groups alone)
  pkill: string;  // absolute path to pkill, run as the runner to stop what it started
}

// Adapters that start a local process and can go through the runner.
const LOCAL = new Set(['claude', 'grok-cli', 'mock']);

// Who a teammate runs as, or null for the box's own user. Claude and Grok CLI
// follow `runner.user`; the practice teammate stays with the box unless it has
// its own `run_as`. A teammate's `run_as: ""` keeps it with the box.
export function runAsFor(settings: Pick<Settings, 'runner'>, t: TeammateConfig): RunAs | null {
  if (!LOCAL.has(t.adapter)) return null;
  const r = settings.runner;
  const user = t.run_as !== undefined ? t.run_as : t.adapter === 'mock' ? '' : r?.user ?? '';
  if (!user) return null;
  return { user, sudo: r?.sudo || '/usr/bin/sudo', group: r?.group ?? 'hq-work', pkill: r?.pkill || '/usr/bin/pkill' };
}

// The checks run as the runner whenever `runner.user` is set: they run code a teammate
// wrote (tests, package.json scripts), so they get no more than the teammate had.
export function checksRunAs(settings: Pick<Settings, 'runner'>): (RunAs & { shell: string }) | null {
  const r = settings.runner;
  if (!r?.user) return null;
  return { user: r.user, sudo: r.sudo || '/usr/bin/sudo', group: r.group ?? 'hq-work', pkill: r.pkill || '/usr/bin/pkill', shell: r.check_shell || '/bin/bash' };
}

// Does any teammate run as someone else? Then the box shares worktrees and per-run files.
export function runnerInUse(settings: Pick<Settings, 'runner' | 'teammates'>): RunAs | null {
  for (const t of settings.teammates) {
    const r = runAsFor(settings, t);
    if (r) return r;
  }
  return null;
}

// What the self-check starts as the runner for this teammate.
export function runnerBin(t: TeammateConfig): string {
  if (t.adapter === 'mock') return 'git'; // the practice teammate commits through the runner
  return t.bin ?? (t.adapter === 'claude' ? 'claude' : 'grok');
}

// Variables that say who the process is. sudo sets them for the runner; passing
// the box's own would point the runner at /home/hq, which it can't (and shouldn't) read.
const IDENTITY = new Set(['HOME', 'USER', 'LOGNAME', 'SHELL', 'MAIL', 'PWD', 'OLDPWD', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function passesToRunner(name: string): boolean {
  return NAME.test(name) && !IDENTITY.has(name) && !name.startsWith('SUDO_');
}

// sudo matches its rules by absolute path, so the box names the binary the same way.
export function resolveBin(bin: string, path = process.env.PATH ?? '', cwd = process.cwd()): string {
  if (isAbsolute(bin)) return bin;
  if (bin.includes('/')) return resolve(cwd, bin);
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return bin;
}

// The same command, started as the runner. Only the variables the adapter
// already passes go along, by name (values never appear on the command line,
// where `ps` and sudo's log would show them).
export function asRunner(r: RunAs, bin: string, args: string[], env: NodeJS.ProcessEnv): { bin: string; args: string[]; env: NodeJS.ProcessEnv; passed: string[] } {
  const passed = Object.keys(env).filter(k => env[k] !== undefined && passesToRunner(k)).sort();
  const out: NodeJS.ProcessEnv = {};
  for (const k of passed) out[k] = env[k];
  const pre = passed.length ? [`--preserve-env=${passed.join(',')}`] : [];
  return { bin: r.sudo, args: ['-n', '-u', r.user, ...pre, '--', resolveBin(bin, env.PATH ?? process.env.PATH), ...args], env: out, passed };
}

// Stops everything the runner started in a run's session. The box can't signal
// another user's processes, so it signals sudo (which passes the signal on to
// the command) and asks the runner's own pkill to stop the rest of the session.
// `sudoAlive` keeps a finished sudo's pid (which may be reused) from being signalled.
export function stopAsRunner(r: RunAs, sid: number, signal: 'TERM' | 'KILL', sudoAlive: boolean): void {
  if (sudoAlive) { try { process.kill(sid, signal === 'TERM' ? 'SIGTERM' : 'SIGKILL'); } catch { /* sudo already gone */ } }
  execFile(r.sudo, ['-n', '-u', r.user, '--', r.pkill, `-${signal}`, '-s', String(sid)], { timeout: 15_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } }, () => undefined);
}

// "sudo: a password is required" and friends: sudo turned the run away before it started.
export function sudoRefusal(stderr: string): string | null {
  const m = stderr.match(/^sudo: .+$/m);
  return m ? m[0].trim() : null;
}

// ---- the shared group and file modes ----

const gids = new Map<string, number | null>();

// The group's id: a number as is, else from /etc/group or getent.
export function gidOf(group: string): number | null {
  if (!group) return null;
  if (/^\d+$/.test(group)) return Number(group);
  if (gids.has(group)) return gids.get(group)!;
  let gid: number | null = null;
  try {
    for (const l of readFileSync('/etc/group', 'utf8').split('\n')) {
      const [name, , id] = l.split(':');
      if (name === group && /^\d+$/.test(id ?? '')) { gid = Number(id); break; }
    }
  } catch { /* try getent */ }
  if (gid === null) {
    try {
      const out = execFileSync('getent', ['group', group], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      const id = out.split(':')[2];
      if (id && /^\d+$/.test(id)) gid = Number(id);
    } catch { /* not there */ }
  }
  gids.set(group, gid);
  return gid;
}

function setGroup(path: string, gid: number | null): void {
  if (gid === null) return;
  try { chownSync(path, -1, gid); } catch { /* the self-check says why */ }
}

// A folder the runner may enter and change: group rwx, setgid so new files keep the group.
export function shareDir(path: string, gid: number | null): void {
  mkdirSync(path, { recursive: true });
  setGroup(path, gid);
  try { chmodSync(path, 0o2770); } catch { /* reported by the self-check */ }
}

// A folder the runner may pass through to reach a file it's named, but not list.
export function passDir(path: string, gid: number | null): void {
  mkdirSync(path, { recursive: true });
  setGroup(path, gid);
  try { chmodSync(path, 0o710); } catch { /* reported by the self-check */ }
}

// A per-run file the runner reads (its team-tools config, its system text).
export function shareFile(path: string, gid: number | null): void {
  setGroup(path, gid);
  try { chmodSync(path, 0o640); } catch { /* fine */ }
}

// Something only the box reads.
export function privateFile(path: string): void {
  try { if (existsSync(path)) chmodSync(path, 0o600); } catch { /* fine */ }
}

// Group read and write on everything under `root` (dirs also setgid and
// group-searchable), nothing for others. Symlinks (borrowed node_modules) are left alone.
export function shareTree(root: string, gid: number | null, skip: (rel: string) => boolean = () => false): void {
  const walk = (p: string, rel: string): void => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (gid !== null && st.gid !== gid) setGroup(p, gid);
    const dir = st.isDirectory();
    const mode = st.mode & 0o7777;
    const want = ((mode | 0o060 | (dir || mode & 0o100 ? 0o010 : 0) | (dir ? 0o2000 : 0)) & ~0o007);
    if (want !== mode) { try { chmodSync(p, want); } catch { /* changed under us */ } }
    if (!dir) return;
    let entries: string[] = [];
    try { entries = readdirSync(p); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e}` : e;
      if (!skip(r)) walk(join(p, e), r);
    }
  };
  walk(root, '');
}

// A repo's git folder, set up so the runner can commit in its worktrees: objects,
// refs, logs and worktrees shared with the group, new ones created shared
// (core.sharedRepository). Its config and hooks stay the box's: a hook the
// runner could write would run as the box. Once per repo per start.
const preparedRepos = new Set<string>();
export function shareRepo(repo: string, gid: number | null): void {
  const key = resolve(repo);
  if (preparedRepos.has(key)) return;
  const common = commonDir(repo);
  if (!common) return;
  try { execFileSync('git', ['config', 'core.sharedRepository', 'group'], { cwd: repo, stdio: 'ignore', timeout: 30_000 }); } catch { /* the runner's commits may fail; the box commits leftovers */ }
  setGroup(common, gid);
  try { chmodSync(common, (statSync(common).mode & 0o777 & ~0o020) | 0o2050); } catch { /* fine */ }
  for (const sub of ['objects', 'refs', 'logs', 'worktrees']) {
    const p = join(common, sub);
    if (sub === 'worktrees' || sub === 'logs') mkdirSync(p, { recursive: true });
    if (existsSync(p)) shareTree(p, gid);
  }
  preparedRepos.add(key);
}

// For tests.
export function forgetSharedRepos(): void { preparedRepos.clear(); }

function commonDir(repo: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).trim();
    return isAbsolute(out) ? out : join(repo, out);
  } catch { return null; }
}

// A worktree the runner works in, and its own folder inside the repo's git folder.
export function shareWorktree(repo: string, wt: string, gid: number | null): void {
  shareRepo(repo, gid);
  shareTree(wt, gid);
  try {
    const m = readFileSync(join(wt, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m);
    if (m) shareTree(isAbsolute(m[1].trim()) ? m[1].trim() : resolve(wt, m[1].trim()), gid);
  } catch { /* a full clone, not a worktree */ }
}

// The box's data folder when a runner is in use: the runner can pass through to
// worktrees, scratch folders and its own run's files, and can't list or read
// anything else (hq.db and the run logs stay the box's alone).
export function prepareDataDir(dataDir: string, gid: number | null): void {
  passDir(dataDir, gid);
  for (const f of ['hq.db', 'hq.db-wal', 'hq.db-shm']) privateFile(join(dataDir, f));
  passDir(join(dataDir, 'runs'), gid);
  shareDir(join(dataDir, 'worktrees'), gid);
  shareDir(join(dataDir, 'scratch'), gid);
}

// Every folder between the data folder and `path` (exclusive) made group-searchable,
// for folders the box makes on the way (worktrees/<project>).
export function shareParents(base: string, path: string, gid: number | null): void {
  const b = resolve(base);
  let p = dirname(resolve(path));
  const dirs: string[] = [];
  while (p.startsWith(b + '/') && p !== b) { dirs.push(p); p = dirname(p); }
  for (const d of dirs.reverse()) if (existsSync(d)) shareDir(d, gid);
}

// ---- the self-check ----

export interface RunnerCheck { ok: boolean; message: string }

// Can the box start this teammate's CLI as the runner, with variables passed by
// name? Runs `<bin> --version` the way a real run starts. A refusal from sudo
// (its lines start "sudo:") fails the check; the tool's own answer doesn't matter.
export async function checkRunner(r: RunAs, bins: string[], dataDir: string | null, timeoutMs = 20_000): Promise<RunnerCheck> {
  const gid = r.group ? gidOf(r.group) : null;
  if (r.group && gid === null) return { ok: false, message: `the group ${r.group} doesn't exist on this server` };
  if (gid !== null && typeof process.getgroups === 'function' && process.getuid?.() !== 0 && process.getegid?.() !== gid && !process.getgroups().includes(gid)) {
    return { ok: false, message: `the box's user isn't in the group ${r.group} yet (restart the box after adding it)` };
  }
  if (dataDir) {
    try { prepareDataDir(dataDir, gid); } catch (err) { return { ok: false, message: `couldn't set up ${dataDir} for ${r.user}: ${err instanceof Error ? err.message : String(err)}` }; }
  }
  // A CLI installed in the box's own home can't be run by the runner (and shouldn't be).
  const home = process.env.HOME ?? '';
  for (const bin of [...new Set(bins)]) {
    const abs = resolveBin(bin);
    if (home && home !== '/' && abs.startsWith(home.replace(/\/$/, '') + '/')) {
      return { ok: false, message: `${abs} is in the box's own home, which ${r.user} can't use; install it for ${r.user} and set the teammate's "bin" to that path (for example /home/${r.user}/.local/bin/${bin.split('/').pop()})` };
    }
  }
  for (const bin of [...new Set(bins)]) {
    const w = asRunner(r, bin, ['--version'], { PATH: process.env.PATH ?? '/usr/bin:/bin' });
    const out = await new Promise<{ err: string | null; stderr: string }>(res => {
      let stderr = '';
      let timedOut = false;
      const cwd = dataDir && existsSync(join(dataDir, 'scratch')) ? join(dataDir, 'scratch') : undefined;
      const child = spawn(w.bin, w.args, { env: w.env, cwd, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (c: string) => { if (stderr.length < 8192) stderr += c; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
      timer.unref();
      child.on('error', e => { clearTimeout(timer); res({ err: (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${r.sudo} isn't there` : e.message, stderr }); });
      child.on('close', () => { clearTimeout(timer); res({ err: timedOut ? `no answer after ${Math.round(timeoutMs / 1000)} s` : null, stderr }); });
    });
    if (out.err) return { ok: false, message: out.err };
    const refused = sudoRefusal(out.stderr);
    if (refused) return { ok: false, message: refused };
  }
  return { ok: true, message: '' };
}
