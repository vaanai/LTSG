// Small git helpers. No shell: every call is execFile with an argument list.
// Anything that writes to a repo goes through that repo's queue, so merges,
// reverts and new worktrees never trip over each other (the merge queue).
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, readFileSync, appendFileSync, lstatSync, realpathSync } from 'node:fs';
import { join, dirname, basename, resolve, isAbsolute } from 'node:path';
import { withoutSecrets } from '../adapters/proc.ts';

export interface GitOut { ok: boolean; stdout: string; stderr: string; code: number }

const IDENTITY = ['-c', 'user.name=HQ', '-c', 'user.email=hq@localhost'];
// Repo hooks are code the team can write, so git gets no box secrets except the
// one a credential helper may need to push.
const gitEnv = (): NodeJS.ProcessEnv => ({ ...withoutSecrets(process.env, ['GITHUB_TOKEN']), GIT_TERMINAL_PROMPT: '0' });

export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<GitOut> {
  return new Promise(res => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, env: gitEnv() }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      res({ ok: !err, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')), code });
    });
  });
}

// Reads only, for the desk's synchronous views (diffstat, patch).
export function gitSync(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, env: gitEnv() });
  } catch { return null; }
}

// ---- the per-repo queue ----
const queues = new Map<string, Promise<unknown>>();
export function withRepo<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repo);
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  queues.set(key, next.catch(() => undefined));
  return next;
}

export function isRepo(path: string | null | undefined): path is string {
  return !!path && existsSync(path) && gitSync(path, ['rev-parse', '--git-dir']) !== null;
}

export function slugify(s: string, max = 40): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '') || 'work';
}

export function branchFor(itemId: number, title: string): string {
  return `hq/${itemId}-${slugify(title)}`;
}

async function hasIdentity(cwd: string): Promise<boolean> {
  return (await git(cwd, ['config', 'user.email'])).stdout.trim() !== '';
}

// The first free branch name: `name`, else `name-2`, `name-3`… Item ids start
// again with a fresh data folder, so an old hq/1-… branch may already be there,
// and new work must never pick up someone's old commits.
export async function freeBranch(repo: string, name: string): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const b = n === 1 ? name : `${name}-${n}`;
    if (!(await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])).ok) return b;
  }
  return `${name}-${Date.now()}`;
}

// Creates (or reuses) a worktree. With a branch, work lands on that branch;
// with detach, it's a read-only snapshot for research. `path` in the answer is
// where it really is: a folder already holding a worktree on another branch (left
// by an older data folder) is never reused or deleted; a fresh one goes next to it.
export async function ensureWorktree(repo: string, path: string, base: string, opt: { branch?: string; detach?: boolean }): Promise<GitOut & { path: string }> {
  return withRepo(repo, async () => {
    let at = path;
    for (let n = 2; existsSync(at); n++) {
      if (existsSync(join(at, '.git'))) {
        if (opt.detach) {
          // A snapshot is read at today's base, not wherever an older run left it.
          await git(at, ['checkout', '-q', '--detach', base]);
          return { ok: true, stdout: '', stderr: '', code: 0, path: at };
        }
        const head = await git(at, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (head.ok && head.stdout.trim() === opt.branch) return { ok: true, stdout: '', stderr: '', code: 0, path: at };
      }
      at = `${path}-${n}`;
    }
    mkdirSync(dirname(at), { recursive: true });
    await git(repo, ['worktree', 'prune']);
    let out: GitOut;
    if (opt.detach) out = await git(repo, ['worktree', 'add', '--detach', at, base]);
    else {
      const exists = (await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${opt.branch}`])).ok;
      out = exists ? await git(repo, ['worktree', 'add', at, opt.branch!]) : await git(repo, ['worktree', 'add', '-b', opt.branch!, at, base]);
    }
    if (out.ok) linkDependencies(repo, at);
    return { ...out, path: at };
  });
}

// A fresh worktree has no node_modules, so the checks would fail for reasons
// that have nothing to do with the work. Link the main checkout's ones in, and
// keep the links out of commits.
function linkDependencies(repo: string, wt: string): void {
  const found: string[] = [];
  const walk = (rel: string, depth: number): void => {
    let entries: string[] = [];
    try { entries = readdirSync(join(repo, rel)); } catch { return; }
    for (const e of entries) {
      if (e === '.git') continue;
      const r = rel ? `${rel}/${e}` : e;
      if (e === 'node_modules') { found.push(r); continue; }
      if (depth < 2) {
        try { if (lstatSync(join(repo, r)).isDirectory()) walk(r, depth + 1); } catch { /* skip */ }
      }
    }
  };
  walk('', 0);
  if (!found.length) return;
  for (const r of found) {
    const target = join(wt, r);
    if (existsSync(target) || !existsSync(dirname(target))) continue;
    try { symlinkSync(join(repo, r), target, 'dir'); } catch { /* not fatal */ }
  }
  const common = gitSync(repo, ['rev-parse', '--git-common-dir'])?.trim();
  if (!common) return;
  const exclude = join(isAbsolute(common) ? common : join(repo, common), 'info', 'exclude');
  try {
    const cur = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!/^node_modules$/m.test(cur)) {
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, `${cur && !cur.endsWith('\n') ? '\n' : ''}# linked into HQ worktrees\nnode_modules\n`);
    }
  } catch { /* not fatal */ }
}

export async function removeWorktree(repo: string, path: string | null): Promise<void> {
  if (!path) return;
  await withRepo(repo, async () => {
    await git(repo, ['worktree', 'remove', '--force', path]);
    await git(repo, ['worktree', 'prune']);
  });
}

// What a best-of-N group made for its attempts and may have left behind when the
// box stopped mid-group: worktrees next to `worktreeBase` named `-a<k>` (or a
// fresh folder beside one) and branches `<branchBase>-a<k>` (or `-a<k>-<n>`).
// Reads only; the caller decides what the item still needs.
export function attemptLeftovers(repo: string, worktreeBase: string, branchBase: string): { worktrees: string[]; branches: string[] } {
  const real = (p: string): string => { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); } };
  const base = real(worktreeBase);
  const isAttemptPath = (p: string): boolean => p.startsWith(`${base}-a`) && /^\d/.test(p.slice(base.length + 2));
  const isAttemptBranch = (b: string): boolean => b.startsWith(`${branchBase}-a`) && /^\d+(-\d+)?$/.test(b.slice(branchBase.length + 2));
  const worktrees: string[] = [];
  const branches = new Set<string>();
  let path = '';
  for (const l of (gitSync(repo, ['worktree', 'list', '--porcelain']) ?? '').split('\n')) {
    if (l.startsWith('worktree ')) {
      path = l.slice(9);
      if (isAttemptPath(path)) worktrees.push(path);
    } else if (l.startsWith('branch refs/heads/') && isAttemptPath(path)) branches.add(l.slice(18));
  }
  for (const b of (gitSync(repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${branchBase}-a*`]) ?? '').split('\n')) {
    if (b && isAttemptBranch(b)) branches.add(b);
  }
  return { worktrees, branches: [...branches] };
}

// Through the repo's queue, so it never races a worktree being made or a merge.
export function deleteBranch(repo: string, branch: string): Promise<GitOut> {
  return withRepo(repo, () => git(repo, ['branch', '-D', branch]));
}

// Commits anything the teammate left uncommitted, so finished work is never lost.
export async function commitLeftovers(wt: string, message: string): Promise<boolean> {
  const status = await git(wt, ['status', '--porcelain']);
  if (!status.ok || !status.stdout.trim()) return false;
  await git(wt, ['add', '-A']);
  const id = (await hasIdentity(wt)) ? [] : IDENTITY;
  return (await git(wt, [...id, 'commit', '-q', '-m', message])).ok;
}

export async function commitsAhead(repo: string, base: string, head: string): Promise<number> {
  const out = await git(repo, ['rev-list', '--count', `${base}..${head}`]);
  return out.ok ? Number(out.stdout.trim()) || 0 : 0;
}

export interface DiffStat { files: { path: string; added: number; removed: number }[]; summary: string }

export function diffstat(repo: string, range: string): DiffStat | null {
  const out = gitSync(repo, ['diff', '--numstat', range]);
  if (out === null) return null;
  const files = out.split('\n').filter(Boolean).map(l => {
    const [a, r, ...p] = l.split('\t');
    return { path: p.join('\t'), added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) };
  });
  const added = files.reduce((s, f) => s + f.added, 0);
  const removed = files.reduce((s, f) => s + f.removed, 0);
  return { files, summary: `${files.length} file${files.length === 1 ? '' : 's'} changed, +${added} −${removed}` };
}

export function patch(repo: string, range: string): string {
  return gitSync(repo, ['diff', '--no-color', range]) ?? '';
}

export function diffSize(repo: string, range: string): number {
  const s = diffstat(repo, range);
  return s ? s.files.reduce((n, f) => n + f.added + f.removed, 0) : Number.MAX_SAFE_INTEGER;
}

export type MergeOutcome = { ok: true; sha: string } | { ok: false; conflict: boolean; error: string };

// Merges a branch into the default branch in the main checkout, with a merge
// commit so it can be undone in one step. A conflict is aborted cleanly.
// With a remote, the default branch first catches up with it (fast-forward only),
// so work pushed from elsewhere is kept and the push after the merge can land.
export function merge(repo: string, branch: string, base: string, message: string, remote?: string | null): Promise<MergeOutcome> {
  return withRepo(repo, async () => {
    const cur = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    if (cur !== base) return { ok: false, conflict: false, error: `the main checkout at ${repo} is on "${cur}", not "${base}"` };
    const id = (await hasIdentity(repo)) ? [] : IDENTITY;
    await clearInterruptedMerge(repo, branch);
    if (remote) await catchUp(repo, remote, base);
    const out = await git(repo, [...id, 'merge', '--no-ff', '--no-edit', '-m', message, branch]);
    if (!out.ok) {
      const files = (await git(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim().split('\n').filter(Boolean);
      await git(repo, ['merge', '--abort']);
      return files.length
        ? { ok: false, conflict: true, error: `merge conflict in ${files.join(', ')}` }
        : { ok: false, conflict: false, error: (out.stderr || out.stdout).trim().slice(-1500) };
    }
    return { ok: true, sha: (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim() };
  });
}

// A merge of `branch` that was killed before it committed (the box died inside
// it, say in a slow pre-merge-commit hook) leaves the merged files staged in the
// main checkout, and every later merge then refuses to run. When the checkout
// holds exactly what merging `branch` into HEAD gives, staged, and nothing else,
// that's our own unfinished merge: put the checkout back so it can run again.
// Anything else in the checkout is someone's own work and is left alone.
async function clearInterruptedMerge(repo: string, branch: string): Promise<void> {
  if (!(await git(repo, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()) return;
  if (!(await git(repo, ['diff', '--quiet'])).ok) return; // unstaged changes: not the box's
  const merged = await git(repo, ['merge-tree', '--write-tree', 'HEAD', branch]);
  if (!merged.ok) return; // it conflicts, or git is older than 2.38
  const staged = await git(repo, ['write-tree']);
  const want = merged.stdout.trim().split('\n')[0];
  if (!staged.ok || !want || staged.stdout.trim() !== want) return;
  await git(repo, ['reset', '-q', '--hard', 'HEAD']);
}

// The merge commit on `base` that brought `branch` in, when its commits are
// already there (merged by hand, or by the box just before it stopped). Null when
// the branch is gone, isn't on base, or came in without a merge commit (then it
// can't be told apart from a branch that never had commits of its own).
export async function landedMerge(repo: string, branch: string, base: string): Promise<{ sha: string } | null> {
  const tip = (await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])).stdout.trim();
  if (!tip) return null;
  if (!(await git(repo, ['merge-base', '--is-ancestor', tip, base])).ok) return null;
  const merges = (await git(repo, ['rev-list', '--merges', '--parents', '--reverse', `${tip}..${base}`])).stdout.split('\n').filter(Boolean);
  const m = merges.find(l => l.split(' ').slice(2).includes(tip));
  return m ? { sha: m.split(' ')[0] } : null;
}

// Fast-forwards the checked-out default branch to the remote's, when the remote
// is simply ahead. Diverged, offline or a dirty checkout: left as it is (the
// push afterwards says what's wrong). Call inside the repo's queue.
async function catchUp(repo: string, remote: string, base: string): Promise<void> {
  if (!(await git(repo, ['fetch', '--quiet', remote, base], 120_000)).ok) return;
  if (!(await git(repo, ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'])).ok) return;
  await git(repo, ['merge', '--ff-only', '--quiet', 'FETCH_HEAD']);
}

// `onSha` hears which commit is about to go out, before it does, so the box can
// recognise its own push when GitHub reports it.
export function push(repo: string, remote: string, branch: string, onSha?: (sha: string) => void): Promise<GitOut> {
  return withRepo(repo, async () => {
    const head = await git(repo, ['rev-parse', `refs/heads/${branch}`]);
    if (head.ok && onSha) onSha(head.stdout.trim());
    return git(repo, ['push', remote, branch], 300_000);
  });
}

// Undoes a merge commit with a new commit (history keeps both).
export function revertMerge(repo: string, sha: string, base: string, remote?: string | null): Promise<{ ok: boolean; sha?: string; error?: string }> {
  return withRepo(repo, async () => {
    const cur = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    if (cur !== base) return { ok: false, error: `the main checkout is on "${cur}", not "${base}"` };
    if (remote) await catchUp(repo, remote, base);
    const parents = (await git(repo, ['rev-list', '--parents', '-n', '1', sha])).stdout.trim().split(' ').length - 1;
    const id = (await hasIdentity(repo)) ? [] : IDENTITY;
    const out = await git(repo, [...id, 'revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), sha]);
    if (!out.ok) { await git(repo, ['revert', '--abort']); return { ok: false, error: (out.stderr || out.stdout).trim().slice(-1500) }; }
    return { ok: true, sha: (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim() };
  });
}

// Brings an undone merge's change back as one new commit in the worktree `wt`
// (a fresh branch from the current default branch): reverts the undo when that
// commit is known, else replays the merge against its first parent. A conflict is
// aborted and the worktree left as it was.
export async function reapply(wt: string, mergeSha: string, revertSha: string | null): Promise<{ ok: true; how: 'revert' | 'cherry-pick' } | { ok: false; error: string }> {
  const id = (await hasIdentity(wt)) ? [] : IDENTITY;
  if (revertSha && (await git(wt, ['cat-file', '-e', `${revertSha}^{commit}`])).ok) {
    const out = await git(wt, [...id, 'revert', '--no-edit', revertSha]);
    if (out.ok) return { ok: true, how: 'revert' };
    await git(wt, ['revert', '--abort']);
  }
  const parents = (await git(wt, ['rev-list', '--parents', '-n', '1', mergeSha])).stdout.trim().split(' ').length - 1;
  if (parents < 1) return { ok: false, error: `the merge commit ${mergeSha.slice(0, 10)} isn't in the repo` };
  const out = await git(wt, [...id, 'cherry-pick', ...(parents > 1 ? ['-m', '1'] : []), mergeSha]);
  if (out.ok) return { ok: true, how: 'cherry-pick' };
  await git(wt, ['cherry-pick', '--abort']);
  return { ok: false, error: (out.stderr || out.stdout).trim().slice(-600) };
}

// Undoes a range of commits someone pushed to the remote's default branch.
export function revertPushed(repo: string, remote: string, base: string, before: string, after: string, onSha?: (sha: string) => void): Promise<{ ok: boolean; error?: string }> {
  return withRepo(repo, async () => {
    const steps: string[][] = [
      ['fetch', remote, base],
      ['merge', '--ff-only', `${remote}/${base}`],
      ['revert', '--no-edit', `${before}..${after}`],
    ];
    const id = (await hasIdentity(repo)) ? [] : IDENTITY;
    for (const s of steps) {
      const out = await git(repo, s[0] === 'revert' ? [...id, ...s] : s, 300_000);
      if (!out.ok) {
        if (s[0] === 'revert') await git(repo, ['revert', '--abort']);
        return { ok: false, error: `git ${s[0]} failed: ${(out.stderr || out.stdout).trim().slice(-800)}` };
      }
    }
    const head = await git(repo, ['rev-parse', 'HEAD']);
    if (head.ok && onSha) onSha(head.stdout.trim());
    const p = await git(repo, ['push', remote, base], 300_000);
    return p.ok ? { ok: true } : { ok: false, error: `reverted locally but the push failed: ${p.stderr.trim().slice(-800)}` };
  });
}

// Brings a cloud teammate's branch from the remote into the item's worktree.
export async function adoptRemoteBranch(wt: string, remote: string, branch: string): Promise<GitOut> {
  const f = await git(wt, ['fetch', remote, branch], 300_000);
  if (!f.ok) return f;
  return git(wt, ['reset', '--hard', 'FETCH_HEAD']);
}

export function remoteUrl(repo: string, remote: string): string | null {
  return gitSync(repo, ['remote', 'get-url', remote])?.trim() || null;
}
