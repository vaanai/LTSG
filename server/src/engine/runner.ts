// Starts teammate runs through their adapters and watches them: records the
// run, hands out a per-run token for the team tools, turns progress into
// throttled desk events, and saves exactly what came back.
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Hq } from './hq.ts';
import { log } from './hq.ts';
import type { Item, Project, Run, Handoff } from '../types.ts';
import type { TeammateConfig } from '../config.ts';
import type { Adapter, RunHandle, RunResult } from '../adapters/types.ts';
import { getAdapter } from '../adapters/index.ts';
import type { AdapterDeps } from '../adapters/index.ts';
import { line } from './util.ts';
import { isLimitError, isLoginError } from '../adapters/limits.ts';
import type { LimitHit } from '../adapters/limits.ts';
import { runAsFor, gidOf, passDir, shareDir, shareFile } from '../adapters/runas.ts';

const PROGRESS_EVERY_MS = 10_000;
const TOKEN_GRACE_MS = 10 * 60_000;

export interface RunSpec {
  item: Item;
  project: Project;
  teammate: TeammateConfig;
  role: Run['role'];
  model: string;
  effort: string;
  prompt: string;
  system: string;
  cwd: string | null;
  resumeSessionId?: string | null;
  resumeOf?: number | null;
  teamTools?: boolean;
  repoUrl?: string | null;
}

interface Active {
  run: Run;
  handle: RunHandle;
  lastOutput: number;
  lastEmit: number;
  lastStore: number;
  pendingHandoff: Handoff | null;
}

export class Runner {
  private hq: Hq;
  private deps: AdapterDeps;
  private active = new Map<number, Active>();
  private tokens = new Map<string, { caller: string; runId: number; expires: number | null }>();
  private lines = new Map<number, string>();
  // Told when any run stops at a usage limit (planner, builder, reviewer alike).
  onLimit: ((t: TeammateConfig, hit: LimitHit, run: Run) => void) | null = null;
  // Told when a run fails because its tool isn't signed in, and when one gets through again.
  onLogin: ((t: TeammateConfig, message: string, run: Run) => void) | null = null;
  onSignedIn: ((t: TeammateConfig) => void) | null = null;

  constructor(hq: Hq, deps: AdapterDeps) {
    this.hq = hq;
    this.deps = deps;
  }

  adapterFor(t: TeammateConfig): Adapter | null {
    return getAdapter(t.adapter, this.deps);
  }

  // ---- per-run tokens for the team tools ----
  mintRunToken(teammateId: string, runId: number): string {
    const token = randomBytes(24).toString('base64url');
    this.tokens.set(token, { caller: teammateId, runId, expires: null });
    return token;
  }
  callerForRunToken(token: string): string | null {
    const t = this.tokens.get(token);
    if (!t) return null;
    if (t.expires !== null && Date.now() > t.expires) { this.tokens.delete(token); return null; }
    return t.caller;
  }
  private expireTokens(runId: number): void {
    const at = Date.now() + TOKEN_GRACE_MS;
    for (const [k, v] of this.tokens) {
      if (v.runId === runId) v.expires = at;
      else if (v.expires !== null && Date.now() > v.expires) this.tokens.delete(k);
    }
  }

  // ---- what's in flight ----
  activeRuns(): Run[] { return [...this.active.values()].map(a => a.run); }
  activeFor(itemId: number): Run[] { return this.activeRuns().filter(r => r.item_id === itemId); }
  latestLine(itemId: number): string | null { return this.lines.get(itemId) ?? null; }
  lastOutput(runId: number): number | null { return this.active.get(runId)?.lastOutput ?? null; }
  isActive(runId: number): boolean { return this.active.has(runId); }
  cancel(runId: number): void { this.active.get(runId)?.handle.cancel(); }
  cancelAll(): void { for (const a of this.active.values()) a.handle.cancel(); }

  // A teammate called the handoff tool mid-run: keep it in case its final message has none.
  stashHandoff(itemId: number, caller: string, h: Handoff): boolean {
    for (const a of this.active.values()) {
      if (a.run.item_id === itemId && a.run.teammate === caller) { a.pendingHandoff = h; return true; }
    }
    return false;
  }

  start(spec: RunSpec): { run: Run; done: Promise<{ run: Run; result: RunResult }> } {
    const { store, bus, settings } = this.hq;
    const adapter = this.adapterFor(spec.teammate);
    if (!adapter) throw new Error(`${spec.teammate.name} isn't started by the box`);

    let run = store.createRun({
      item_id: spec.item.id, project_id: spec.project.id, teammate: spec.teammate.id, role: spec.role, adapter: adapter.id,
      model_requested: spec.model, effort_requested: spec.effort, resume_of: spec.resumeOf ?? null,
    });
    const dir = join(settings.data_dir, 'runs', String(run.id));
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, 'output.log');
    // Through a runner, the run's folder can be passed through (not listed) by the shared
    // group, so the runner reaches the files it's handed; its log stays the box's.
    const runAs = runAsFor(settings, spec.teammate);
    const gid = runAs?.group ? gidOf(runAs.group) : null;
    if (runAs) {
      passDir(join(settings.data_dir, 'runs'), gid);
      passDir(dir, gid);
      writeFileSync(logPath, '', { flag: 'a', mode: 0o600 });
      chmodSync(logPath, 0o600);
    }
    // The runner can't read the box's own folder; with nowhere else to work, it gets a scratch folder.
    let cwd = spec.cwd;
    if (runAs && !cwd) { cwd = join(settings.data_dir, 'scratch', `run-${run.id}`); shareDir(cwd, gid); }

    // Local teammates get the team tools through a per-run MCP config.
    let mcpConfigPath: string | undefined;
    if (spec.teamTools !== false && adapter.id === 'claude') {
      const token = this.mintRunToken(spec.teammate.id, run.id);
      const host = ['0.0.0.0', '::', '', 'localhost'].includes(settings.host) ? '127.0.0.1' : settings.host;
      mcpConfigPath = join(dir, 'mcp.json');
      writeFileSync(mcpConfigPath, JSON.stringify({
        mcpServers: { hq: { type: 'http', url: `http://${host}:${settings.port}/mcp`, headers: { Authorization: `Bearer ${token}` } } },
      }, null, 2), { mode: 0o600 });
      if (runAs) shareFile(mcpConfigPath, gid);
    }
    run = store.updateRun(run.id, { log_path: logPath });

    const entry: Active = { run, handle: { cancel: () => undefined, done: Promise.resolve(null as unknown as RunResult) }, lastOutput: Date.now(), lastEmit: 0, lastStore: Date.now(), pendingHandoff: null };
    this.active.set(run.id, entry);

    let handle: RunHandle;
    try {
      handle = adapter.start({
      run, item: spec.item, project: spec.project, teammate: spec.teammate, prompt: spec.prompt, system: spec.system,
      cwd, model: spec.model, effort: spec.effort, resumeSessionId: spec.resumeSessionId ?? undefined,
      mcpConfigPath, logPath, wallClockMs: settings.run_wall_clock_minutes * 60_000, repoUrl: spec.repoUrl ?? null,
      baseRef: spec.project.default_branch, runAs, runnerGid: gid,
    }, p => {
      if (runAs && p.ran_as) p.ran_as = { ...p.ran_as, user: runAs.user };
      const now = Date.now();
      entry.lastOutput = now;
      const patch: Partial<Run> = {};
      if (p.session_id && p.session_id !== entry.run.session_id) patch.session_id = p.session_id;
      if (p.ran_as) patch.ran_as = p.ran_as;
      if (p.wheel) patch.wheel = p.wheel;
      if (Object.keys(patch).length || now - entry.lastStore > PROGRESS_EVERY_MS) {
        entry.run = store.updateRun(run.id, { ...patch, last_output_at: new Date(now).toISOString() });
        entry.lastStore = now;
      }
      if (patch.session_id && spec.role !== 'reviewer' && spec.role !== 'planner') store.updateItem(spec.item.id, { session_ref: patch.session_id });
      if (p.ran_as?.warnings.length) {
        bus.emit({ type: 'run.ran_as_warning', importance: 'notable', actor: spec.teammate.id, project_id: spec.project.id, item_id: spec.item.id, run_id: run.id,
          summary: `#${spec.item.id} ran weaker than asked: ${p.ran_as.warnings.join('; ')}`, data: { warnings: p.ran_as.warnings } });
      }
      if (p.line) {
        if (spec.role !== 'reviewer' && spec.role !== 'planner') this.lines.set(spec.item.id, p.line);
        if (now - entry.lastEmit >= PROGRESS_EVERY_MS) {
          entry.lastEmit = now;
          bus.emit({ type: 'run.progress', importance: 'info', actor: spec.teammate.id, project_id: spec.project.id, item_id: spec.item.id, run_id: run.id,
            summary: `${spec.teammate.name}: ${line(p.line, 160)}`, data: { role: spec.role } });
        }
      }
    });
    } catch (err) {
      // Never leave a run that didn't start counted as active: the item would wait on it forever.
      this.active.delete(run.id);
      this.expireTokens(run.id);
      store.updateRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), error: `could not start: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    }
    entry.handle = handle;
    entry.run = store.updateRun(run.id, { status: 'running', pid: handle.pid ?? null });
    bus.emit({
      type: 'run.started', importance: 'info', actor: spec.teammate.id, project_id: spec.project.id, item_id: spec.item.id, run_id: run.id,
      summary: `${spec.teammate.name} started ${roleWords(spec.role)} #${spec.item.id} on ${spec.model} at ${spec.effort}${spec.resumeSessionId ? ' (same session)' : ''}`,
      data: { role: spec.role, model: spec.model, effort: spec.effort, resumed: !!spec.resumeSessionId },
    });

    const done = handle.done.catch((err: unknown): RunResult => ({
      status: 'failed', session_id: null, ran_as: null, cost_usd: null, turns: null, denials: [], result_text: null, handoff: null,
      error: err instanceof Error ? err.message : String(err), wheel: null,
    })).then(result => {
      if (runAs && result.ran_as) result.ran_as = { ...result.ran_as, user: runAs.user };
      const handoff = result.handoff ?? entry.pendingHandoff;
      const final = store.updateRun(run.id, {
        status: result.status, ended_at: new Date().toISOString(), last_output_at: new Date(entry.lastOutput).toISOString(),
        session_id: result.session_id ?? entry.run.session_id, ran_as: result.ran_as ?? entry.run.ran_as,
        cost_usd: result.cost_usd, turns: result.turns, denials: result.denials, result_text: result.result_text,
        handoff, wheel: result.wheel ?? entry.run.wheel, error: result.error,
      });
      this.active.delete(run.id);
      this.expireTokens(run.id);
      if (final.session_id && spec.role !== 'reviewer' && spec.role !== 'planner') store.updateItem(spec.item.id, { session_ref: final.session_id });
      const limited = isLimitError(result.error) && result.limit ? result.limit : null;
      const signedOut = isLoginError(result.error) ? (result.login?.message ?? result.error!.slice(6).trim()) : null;
      bus.emit({
        type: 'run.finished', importance: 'info', actor: spec.teammate.id, project_id: spec.project.id, item_id: spec.item.id, run_id: run.id,
        summary: limited
          ? `${spec.teammate.name} hit a usage limit on #${spec.item.id} (${roleWords(spec.role)})`
          : signedOut ? `${spec.teammate.name} couldn't start ${roleWords(spec.role)} #${spec.item.id}: not signed in on the box`
          : `${spec.teammate.name} finished ${roleWords(spec.role)} #${spec.item.id}: ${result.status}${result.error ? ` (${line(result.error, 120)})` : ''}`,
        data: { role: spec.role, status: result.status, cost_usd: result.cost_usd, ...(limited ? { limit: true, resets_at: limited.resets_at } : {}), ...(signedOut ? { login: true } : {}) },
      });
      if (limited) {
        try { this.onLimit?.(spec.teammate, limited, final); } catch (err) { log('error', 'could not record a usage limit', err); }
      }
      if (signedOut) {
        try { this.onLogin?.(spec.teammate, signedOut, final); } catch (err) { log('error', 'could not record a sign-in problem', err); }
      } else if (result.status === 'succeeded' || result.status === 'unverified') {
        try { this.onSignedIn?.(spec.teammate); } catch (err) { log('error', 'could not clear a sign-in hold', err); }
      }
      return { run: final, result: { ...result, handoff } };
    }).catch(err => {
      log('error', `run ${run.id} could not be recorded`, err);
      this.active.delete(run.id);
      throw err;
    });
    return { run: entry.run, done };
  }
}

function roleWords(role: Run['role']): string {
  switch (role) {
    case 'planner': return 'planning';
    case 'reviewer': return 'reviewing';
    case 'researcher': return 'looking into';
    case 'retry': return 'another try at';
    default: return 'work on';
  }
}
