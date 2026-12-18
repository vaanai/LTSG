// GitHub webhooks. Issues labelled "hq" become work; pushes to a default
// branch that didn't come from the box (by login, or by a commit the box
// remembers pushing) are flagged (the engine decides what
// to do about them); finished checks are passed along as events.
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { Hq } from '../engine/hq.ts';
import type { EngineApi } from '../engine/contract.ts';
import type { Project } from '../types.ts';
import type { Settings } from '../config.ts';
import { Router, HttpError } from '../api/router.ts';
import type { Ctx } from '../api/router.ts';
import { safeEqual } from '../api/auth.ts';
import { pushedByBox } from '../engine/pushes.ts';

type Obj = Record<string, any>; // GitHub payloads are big and loose; read them defensively

type GithubSettings = Settings['github'];

export function verifySignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const want = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  return safeEqual(header, want);
}

export function githubRouter(hq: Hq, engine: EngineApi): Router {
  const r = new Router();
  r.post('/hooks/github', ctx => handle(hq, engine, ctx), { bodyLimit: 10 * 1024 * 1024 });
  return r;
}

function handle(hq: Hq, engine: EngineApi, ctx: Ctx): unknown {
  const gh: GithubSettings = hq.settings.github;
  if (!gh.enabled) throw new HttpError(404, 'GitHub hooks are off');
  const secret = hq.secrets.githubWebhookSecret;
  if (!secret) throw new HttpError(503, 'GITHUB_WEBHOOK_SECRET is not set');
  const sig = ctx.req.headers['x-hub-signature-256'];
  if (!verifySignature(secret, ctx.raw, Array.isArray(sig) ? sig[0] : sig)) throw new HttpError(401, 'bad signature');

  const event = String(ctx.req.headers['x-github-event'] ?? '');
  const p = payloadOf(ctx);
  const repo = String(p.repository?.full_name ?? '');

  if (event === 'ping') return { ok: true, pong: true };
  if (event === 'issues') return onIssue(hq, engine, gh, p, repo);
  if (event === 'push') return onPush(hq, gh, p, repo);
  if ((event === 'check_run' || event === 'check_suite') && p.action === 'completed') return onCheck(hq, event, p, repo);
  return { ok: true, ignored: event || 'unknown' };
}

function payloadOf(ctx: Ctx): Obj {
  if (ctx.body && typeof ctx.body === 'object') return ctx.body as Obj;
  // GitHub's form-encoded option: payload=<json>
  const form = new URLSearchParams(ctx.raw.toString('utf8'));
  try { return JSON.parse(form.get('payload') ?? '{}'); } catch { throw new HttpError(400, 'payload is not JSON'); }
}

function onIssue(hq: Hq, engine: EngineApi, gh: GithubSettings, p: Obj, repo: string): unknown {
  const label = gh.label ?? 'hq';
  const issue = p.issue ?? {};
  const has = (Array.isArray(issue.labels) ? issue.labels : []).some((l: Obj) => l?.name === label);
  const wanted = (p.action === 'opened' && has) || (p.action === 'labeled' && p.label?.name === label);
  if (!wanted) return { ok: true, ignored: `issues.${p.action}` };

  // Opening an issue with the label sends both "opened" and "labeled": file it once.
  const seenKey = `github_issue:${repo}#${issue.number}`;
  if (hq.store.getKv(seenKey)) return { ok: true, duplicate: true };

  const project_id = projectForRepo(hq, repo) ?? hq.store.listProjects()[0]?.id;
  if (!project_id) throw new HttpError(409, 'no project to file the issue in');
  const title = String(issue.title ?? '').slice(0, 300);
  const body = String(issue.body ?? '').slice(0, 30_000);
  const text = `${title}\n\n${body}\n\n(GitHub issue ${repo}#${issue.number}: ${issue.html_url ?? ''})`.trim();
  // Text someone else wrote is marked as outside text, even if the owner labelled it.
  // So is an issue a stranger opened with the label already on (an issue template
  // can add it): GitHub says how the author relates to the repo.
  const author = issue.user?.login;
  const trusted = ['OWNER', 'MEMBER', 'COLLABORATOR'];
  const stranger = typeof issue.author_association === 'string' && !trusted.includes(issue.author_association);
  const outside = (!!author && author !== p.sender?.login) || stranger;
  const item = engine.ask(text, { source: 'owner', actor: 'github', project_id, outside_text: outside });
  hq.store.setKv(seenKey, String(item.id));
  return { ok: true, item_id: item.id };
}

function onPush(hq: Hq, gh: GithubSettings, p: Obj, repo: string): unknown {
  const branch = p.repository?.default_branch;
  if (!branch || p.ref !== `refs/heads/${branch}`) return { ok: true, ignored: 'not the default branch' };
  const sender = String(p.sender?.login ?? p.pusher?.name ?? 'someone');
  // The box's own pushes: by its login when one is set, and always by the commit it remembers pushing.
  if ((gh.bot_login && sender === gh.bot_login) || pushedByBox(hq, p.after)) return { ok: true, ignored: 'pushed by the box' };
  const commits = Array.isArray(p.commits) ? p.commits.length : 0;
  const project_id = projectForRepo(hq, repo);
  const ev = hq.bus.emit({
    type: 'github.push_to_main',
    importance: 'needs_owner',
    actor: 'github',
    project_id,
    summary: p.deleted
      ? `${sender} deleted ${branch} on ${repo}, outside the box.`
      : `${sender} pushed ${commits} commit${commits === 1 ? '' : 's'} to ${branch} on ${repo}, outside the box.`,
    data: {
      repo, branch, sender, before: p.before, after: p.after, forced: !!p.forced, deleted: !!p.deleted,
      commits, compare: p.compare, head_message: String(p.head_commit?.message ?? '').slice(0, 500),
    },
  });
  return { ok: true, event_id: ev.id };
}

function onCheck(hq: Hq, event: string, p: Obj, repo: string): unknown {
  const c = event === 'check_run' ? p.check_run ?? {} : p.check_suite ?? {};
  const branch = event === 'check_run' ? c.check_suite?.head_branch : c.head_branch;
  const conclusion = String(c.conclusion ?? 'unknown');
  const name = String(event === 'check_run' ? c.name ?? 'check' : c.app?.name ?? 'checks');
  const item = branch ? hq.store.listItems({ limit: 500 }).find(i => i.branch === branch) : undefined;
  const bad = ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(conclusion);
  const ev = hq.bus.emit({
    type: 'github.check',
    importance: bad ? 'notable' : 'info',
    actor: 'github',
    project_id: item?.project_id ?? projectForRepo(hq, repo),
    item_id: item?.id ?? null,
    summary: `${name} ${conclusion} on ${branch ?? c.head_sha ?? repo}`,
    data: { repo, kind: event, name, conclusion, branch: branch ?? null, head_sha: c.head_sha ?? null, url: c.html_url ?? c.url ?? null },
  });
  return { ok: true, event_id: ev.id };
}

// ---- which project a repo belongs to ----

const urlCache = new Map<string, string | null>();

function remoteUrl(p: Project): string | null {
  if (!p.repo_path || !p.remote) return null;
  const key = `${p.repo_path}|${p.remote}`;
  if (urlCache.has(key)) return urlCache.get(key)!;
  let url: string | null = null;
  try {
    url = execFileSync('git', ['-C', p.repo_path, 'remote', 'get-url', p.remote], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { url = null; }
  urlCache.set(key, url);
  return url;
}

export function projectForRepo(hq: Hq, fullName: string): string | null {
  if (!fullName) return null;
  const mapped = hq.settings.github.repos?.[fullName];
  if (mapped && hq.store.getProject(mapped)) return mapped;
  const esc = fullName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`[/:]${esc}(\\.git)?/?$`);
  for (const p of hq.store.listProjects()) {
    const candidates = [p.remote, remoteUrl(p)];
    if (candidates.some(u => u && re.test(u.toLowerCase()))) return p.id;
  }
  return null;
}
