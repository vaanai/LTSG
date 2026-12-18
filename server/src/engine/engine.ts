// The engine: turns asks into plans, plans into runs, runs into checked and
// merged work, and keeps the owner's inbox honest. Event-driven: things move
// the moment something happens; a 30-second tick only catches what slipped.
//
// The only things enforced in code are the ones that can't be taken back:
// money, posting in his name, secrets, irreversible deletes. Everything else
// is the team's judgment, and what happened is recorded so they can learn.
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Hq } from './hq.ts';
import { log } from './hq.ts';
import { ROOT } from '../config.ts';
import type { Item, Run, Decision, DecisionOption, Project, Plan, Handoff, Importance, Risk, Note, HqEvent, ItemKind, ItemState } from '../types.ts';
import type {
  EngineApi, AskOpts, LaunchOpts, ItemAction, ControlAction, Board, ItemSummary, ItemDetail, TeamView, SinceView, TeamOps, RecordRow,
} from './contract.ts';
import type { RunResult } from '../adapters/types.ts';
import { isLimitError, isLoginError, isHoldError, clockWords } from '../adapters/limits.ts';
import type { LimitHit } from '../adapters/limits.ts';
import type { TeammateConfig, Settings } from '../config.ts';
import { heldUntil, limitOwner, repoMissing, codeKind, loginHold, loginAdvice, runnerHold, runnerHoldFor } from './holds.ts';
import type { LoginHold, RunnerHold } from './holds.ts';
import { runAsFor, runnerBin, runnerInUse, checksRunAs, checkRunner, gidOf, shareWorktree, shareDir, shareParents, sudoRefusal, resolveBin } from '../adapters/runas.ts';
import type { RunAs } from '../adapters/runas.ts';
import { userInfo } from 'node:os';
import type { AdapterDeps } from '../adapters/index.ts';
import { requestRestart } from '../lifecycle.ts';
import { rememberPush } from './pushes.ts';
import { Runner } from './runner.ts';
import { Views, FINAL_STATES } from './views.ts';
import * as git from './git.ts';
import { runChecks, describeChecks, failureOutput, checkEdits, describeCheckEdits } from './checks.ts';
import type { ChecksOutcome, CheckEdit } from './checks.ts';
import { plannerPrompt, parsePlan, normalizePlan, heuristicPlan } from './planner.ts';
import type { Piece } from './planner.ts';
import { contextPack, continuationPrompt, reviewerPrompt, parseVerdict, describeVerdict } from './context.ts';
import type { Verdict } from './context.ts';
import { backupDb, listBackups, sizeWords } from './backup.ts';
import { routingPrompt, parseRouting, deterministicLook, workRuns, workRows, recordLine } from './routing.ts';
import type { RoutingLook } from './routing.ts';
import type { BackupResult } from './backup.ts';
import {
  EngineError, loadPrompt, line, localClock, clockTime, tail, teammate, startable, firstBuilder, otherVendor, strongerEffort, atLeast,
  isRisky, cardRisk, RISKY,
} from './util.ts';

const TICK_MS = 30_000;
const CHECK_TIMEOUT_MS = 30 * 60_000;
const WAITING_LONG_MS = 24 * 3600_000;
const LOGIN_RECHECK_MS = 15 * 60_000;
const ACTIVE_STATES = ['new', 'planning', 'waiting_owner', 'queued', 'running', 'checking', 'review', 'stuck', 'unverified'];

// What to say to a teammate when its item starts again.
type NextKind = 'checks' | 'owner' | 'answer' | 'restart' | 'stall' | 'conflict' | 'denied' | 'retry' | 'limit' | 'login' | 'redo';
interface Next {
  kind: NextKind;
  body: string;
  warm: boolean;               // continue the same session if possible
  role: 'builder' | 'retry';
  redo?: { merge_sha: string; revert_sha: string | null }; // an undone change coming back: re-applied on a fresh branch first
  teammate?: string;
  model?: string;
  effort?: string;
}

// Best of N: parallel attempts on separate worktrees; the checks pick the winner.
interface Member { runId: number; teammate: string; model: string; effort: string; worktree: string; branch: string; state: 'running' | 'checking' | 'passed' | 'failed' | 'lost'; size: number; run?: Run; checks?: ChecksOutcome; why?: string }
interface Group { itemId: number; members: Member[]; decided: boolean }

type PlanX = Plan & { owner_review?: boolean };

export interface EngineOptions {
  adapters?: Partial<AdapterDeps>;   // inject fetch for the Grok cloud adapter in tests
  tickMs?: number;
  promptsDir?: string;
  loginRecheckMs?: number;           // how often one item is let through to see if a missing sign-in is fixed
  practicePlanner?: boolean;         // let the practice teammate plan (tests); normally a mock planner means the box plans by itself
}

export class Engine implements EngineApi {
  private hq: Hq;
  private runner: Runner;
  private views: Views;
  private opts: EngineOptions;
  private timer: NodeJS.Timeout | null = null;
  private kickPending = false;
  private stopping = false;
  private starting = new Set<number>();          // items whose run is being set up
  private planning = new Set<number>();          // items with a planner run in flight
  private groups = new Map<number, Group>();
  private cancelReasons = new Map<number, 'stall' | 'owner' | 'lost' | 'checks'>();
  private quietAlarmed = new Set<number>();
  private cardTimers = new Map<number, NodeJS.Timeout>();
  private limitTimers = new Map<string, NodeJS.Timeout>();
  private merging = new Set<number>();           // items with a merge in flight
  private undoing = new Set<number>();           // items with an undo in flight
  private runnerChecking = new Set<string>();    // runner users whose self-check is under way
  private backingUp: Promise<BackupResult | null> | null = null;
  private looking: Promise<void> | null = null;          // the weekly look, while it runs
  private unsubscribe: (() => void) | null = null;
  ops: TeamOps;

  constructor(hq: Hq, opts: EngineOptions = {}) {
    this.hq = hq;
    this.opts = opts;
    this.runner = new Runner(hq, { secrets: hq.secrets, ...opts.adapters });
    this.views = new Views(hq, { activeRuns: () => this.runner.activeRuns(), latestLine: id => this.runner.latestLine(id) });
    this.runner.onLimit = (t, hit) => this.noteLimit(t, hit);
    this.runner.onLogin = (t, message) => {
      const r = runAsFor(this.hq.settings, t);
      if (r && sudoRefusal(message)) this.noteRunner(r, message);
      else this.noteLogin(t, message);
    };
    this.runner.onSignedIn = t => this.clearLogin(t, 'signed_in');
    this.ops = this.makeOps();
  }

  // ================= lifecycle =================

  start(): void {
    this.stopping = false;
    // A problem picking up old work is reported, never a reason not to start.
    try { this.recover(); } catch (err) { this.boxProblem(null, 'picking up work from before the restart', err); }
    this.unsubscribe = this.hq.bus.on(e => this.onEvent(e));
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? TICK_MS);
    this.timer.unref();
    for (const d of this.hq.store.listDecisions({ status: 'open', limit: 1000 })) this.armCardTimer(d);
    for (const t of this.hq.settings.teammates) { const until = heldUntil(this.hq, t.id); if (until) this.armLimitTimer(t.id, until); }
    // Teammates that run as another user wait until the box knows it can start them that way.
    this.checkRunners();
    this.tick();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    for (const t of this.cardTimers.values()) clearTimeout(t);
    this.cardTimers.clear();
    for (const t of this.limitTimers.values()) clearTimeout(t);
    this.limitTimers.clear();
    // Stop child processes; the next start() picks their items up again.
    this.runner.cancelAll();
  }

  mintRunToken(teammateId: string, runId: number): string { return this.runner.mintRunToken(teammateId, runId); }
  callerForRunToken(token: string): string | null { return this.runner.callerForRunToken(token); }

  // Runs a previous process left behind become failed and their items pick up again.
  private recover(): void {
    const { store } = this.hq;
    const left = store.listRuns({ statuses: ['running', 'starting'], limit: 5000 }).filter(r => r.adapter !== 'pull');
    for (const r of left) store.updateRun(r.id, { status: 'failed', error: 'box restarted', ended_at: new Date().toISOString() });
    for (const item of store.listItems({ states: ['planning', 'running', 'checking'], limit: 5000 })) {
      if (item.state === 'planning') { store.updateItem(item.id, { state: 'new' }); continue; }
      // A split item "runs" while its pieces do; it has no run of its own to pick up.
      if (item.state === 'running' && this.isSplit(item)) { this.updateParent(item.id); continue; }
      const pullRun = store.listRuns({ item_id: item.id, statuses: ['running'], limit: 1 })[0];
      if (pullRun?.adapter === 'pull') continue; // a pull teammate still has it
      if (item.state === 'checking') {
        const work = this.lastWorkRun(item.id, true);
        if (work && item.worktree && existsSync(item.worktree)) { void this.checkStage(item.id, work).catch(err => this.boxProblem(item, 'checks', err)); continue; }
      }
      const piece = this.piece(item);
      const groupLost = (piece?.attempts ?? 1) > 1 && !item.worktree;
      this.setNext(item.id, { kind: 'restart', body: '', warm: !groupLost, role: 'builder' });
      store.updateItem(item.id, { state: 'queued' });
      this.emit(item, 'item.requeued', `#${item.id} picks up again after the box restarted`, 'info');
    }
    if (left.length) log('info', `recovered ${left.length} run(s) from before the restart`);
    // Best-of-N attempts live only in memory while they run, so a restart orphans their
    // worktrees and branches. Nothing is running yet, so all but what the item kept go.
    const since = new Date(Date.now() - 14 * 24 * 3600_000).toISOString();
    for (const item of store.listItems({ since, limit: 5000 })) {
      if ((this.piece(item)?.attempts ?? 1) > 1) this.sweepAttempts(item);
    }
    this.rescue(0);
  }

  // Removes a best-of-N group's attempt worktrees and branches, keeping the one the item
  // carries on (a failed group keeps its first attempt as the item's branch). The removals
  // are queued on the repo in order, ahead of any new worktree made for the item.
  private sweepAttempts(item: Item): void {
    const project = this.hq.store.getProject(item.project_id);
    if (!project?.repo_path || !git.isRepo(project.repo_path)) return;
    const repo = project.repo_path;
    const left = git.attemptLeftovers(repo, this.worktreeBase(item), git.branchFor(item.id, item.title));
    const keepWt = item.worktree && existsSync(item.worktree) ? realpathSync(item.worktree) : null;
    const worktrees = left.worktrees.filter(w => w !== keepWt);
    const branches = left.branches.filter(b => b !== item.branch);
    if (!worktrees.length && !branches.length) return;
    for (const w of worktrees) void git.removeWorktree(repo, w);
    for (const b of branches) void git.deleteBranch(repo, b);
    log('info', `#${item.id}: cleared ${worktrees.length} attempt worktree(s) and ${branches.length} branch(es) left from before the restart`);
  }

  private tick(): void {
    if (this.stopping) return;
    // Each step on its own, so one problem doesn't stop the rest of the loop.
    const steps: [string, () => void][] = [
      ['cards', () => this.expireCards()],
      ['limits', () => this.clearLimits()],
      ['repos', () => this.checkRepos()],
      ['runner', () => this.recheckRunners()],
      ['heartbeat', () => this.heartbeat()],
      ['backup', () => this.nightlyBackup()],
      ['weekly', () => this.weeklyLook()],
      ['waiting', () => this.waitingLong()],
      ['rescue', () => this.rescue()],
      ['planning', () => this.planWaiting()],
      ['dispatch', () => this.dispatch()],
    ];
    for (const [name, fn] of steps) {
      try { fn(); } catch (err) { log('error', `engine tick (${name}) failed`, err); }
    }
  }

  private kick(): void {
    if (this.kickPending || this.stopping) return;
    this.kickPending = true;
    setImmediate(() => { this.kickPending = false; try { this.dispatch(); } catch (err) { log('error', 'dispatch failed', err); } });
  }

  private onEvent(e: HqEvent): void {
    if (e.type === 'github.push_to_main') this.offerRevertPush(e);
  }

  // ================= small helpers =================

  private emit(item: Item | null, type: string, summary: string, importance: Importance = 'info', data: Record<string, unknown> = {}, actor = 'box', run_id: number | null = null): void {
    this.hq.bus.emit({ type, summary, importance, actor, project_id: item?.project_id ?? null, item_id: item?.id ?? null, run_id, data });
  }

  private item(id: number): Item {
    const i = this.hq.store.getItem(id);
    if (!i) throw new EngineError(404, `item ${id} not found`);
    return i;
  }

  private project(id: string): Project {
    const p = this.hq.store.getProject(id);
    if (!p) throw new EngineError(404, `unknown project ${id}`);
    return p;
  }

  private set(id: number, patch: Partial<Item>): Item { return this.hq.store.updateItem(id, patch); }

  // An item whose plan became child items: its pieces do the work.
  private isSplit(item: Item): boolean {
    return (item.plan?.pieces.length ?? 0) > 1 && this.hq.store.listItems({ parent_id: item.id, limit: 1 }).length > 0;
  }

  private piece(item: Item): Piece | null { return (item.plan?.pieces?.[0] as Piece | undefined) ?? null; }

  private kv<T>(key: string): T | null {
    const v = this.hq.store.getKv(key);
    if (!v) return null;
    try { return JSON.parse(v) as T; } catch { return null; }
  }
  private setKv(key: string, v: unknown): void { this.hq.store.setKv(key, v === null ? '' : JSON.stringify(v)); }

  private setNext(id: number, n: Next | null): void { this.setKv(`next:${id}`, n); }
  private getNext(id: number): Next | null { return this.kv<Next>(`next:${id}`); }

  private note(item: Item | null, project_id: string | null, kind: Note['kind'], body: string, author = 'box', run_id: number | null = null): Note {
    return this.hq.store.addNote({ project_id: item?.project_id ?? project_id, item_id: item?.id ?? null, run_id, author, kind, body });
  }

  private lastWorkRun(itemId: number, succeededOnly = false): Run | null {
    return this.hq.store.listRuns({ item_id: itemId, limit: 50 })
      .find(r => (r.role === 'builder' || r.role === 'retry' || r.role === 'researcher') && (!succeededOnly || r.status === 'succeeded')) ?? null;
  }

  private worktreeBase(item: Item): string {
    return join(this.hq.settings.data_dir, 'worktrees', item.project_id, String(item.id));
  }

  // Code work gets a branch; questions and research get a read-only snapshot.
  private branchWork(item: Item, project: Project): boolean {
    return (item.kind === 'change' || item.kind === 'hunt') && git.isRepo(project.repo_path);
  }

  private boxProblem(item: Item | null, what: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    log('error', `${what} failed${item ? ` on #${item.id}` : ''}`, err);
    this.emit(item, 'box.problem', `The box hit a problem with ${what}${item ? ` on #${item.id}` : ''}: ${line(msg, 200)}`, 'alarm', { what });
  }

  private isTheBox(project: Project): boolean {
    if (!project.repo_path) return false;
    try { return realpathSync(project.repo_path) === realpathSync(ROOT); } catch { return false; }
  }

  // ================= cards =================

  private openCard(d: {
    item?: Item | null; project_id?: string | null; kind: Decision['kind']; question: string; facts: string; options: DecisionOption[];
    default_key?: string | null; risk?: Risk; timeout_ms?: number | null; asked_by?: string; data?: unknown; group_key?: string;
  }): Decision {
    const risk = d.risk ?? 'reversible';
    // Only reversible cards with a default ever act by themselves.
    const timeout = risk === 'reversible' && d.default_key && d.timeout_ms ? new Date(Date.now() + d.timeout_ms).toISOString() : null;
    const card = this.hq.store.createDecision({
      item_id: d.item?.id ?? null, project_id: d.item?.project_id ?? d.project_id ?? null, kind: d.kind, question: d.question, facts: d.facts,
      options: d.options, default_key: d.default_key ?? null, risk, timeout_at: timeout, asked_by: d.asked_by ?? 'box', group_key: d.group_key ?? null,
    });
    if (d.data !== undefined) this.setKv(`card:${card.id}`, d.data);
    this.hq.bus.emit({
      type: 'decision.opened', importance: 'needs_owner', actor: d.asked_by ?? 'box', project_id: card.project_id, item_id: card.item_id,
      summary: d.question, data: { decision_id: card.id, kind: card.kind, risk },
    });
    this.armCardTimer(card);
    return card;
  }

  private armCardTimer(d: Decision): void {
    if (!d.timeout_at || d.status !== 'open' || d.risk !== 'reversible') return;
    const ms = Date.parse(d.timeout_at) - Date.now();
    if (ms > 15 * 60_000) return; // the tick catches long ones
    const t = setTimeout(() => { this.cardTimers.delete(d.id); this.expireCards(); }, Math.max(0, ms) + 50);
    t.unref();
    this.cardTimers.set(d.id, t);
  }

  private expireCards(): void {
    const now = new Date().toISOString();
    for (const d of this.hq.store.listDecisions({ status: 'open', limit: 1000 })) {
      if (d.timeout_at && d.timeout_at <= now && d.risk === 'reversible' && d.default_key) {
        try { this.answer(d.id, d.default_key, null, 'timer'); } catch (err) { log('warn', `card ${d.id} could not act on its default`, err); }
      }
    }
  }

  private withdrawCards(itemId: number, kinds?: Decision['kind'][]): void {
    for (const d of this.hq.store.listDecisions({ status: 'open', item_id: itemId })) {
      if (kinds && !kinds.includes(d.kind)) continue;
      this.hq.store.updateDecision(d.id, { status: 'withdrawn', answered_at: new Date().toISOString() });
      this.hq.bus.emit({ type: 'decision.withdrawn', importance: 'info', project_id: d.project_id, item_id: d.item_id, summary: `No longer needed: ${d.question}`, data: { decision_id: d.id } });
    }
  }

  // ================= asking and planning =================

  ask(text: string, opts: AskOpts): Item {
    const body = String(text ?? '').trim();
    if (!body) throw new EngineError(400, 'say what you want');
    const title = line(body.split('\n')[0], 90);
    return this.createAndPlan(title, body, opts);
  }

  private createAndPlan(title: string, body: string, opts: AskOpts): Item {
    const { project, guessed } = this.resolveProject(body, opts.project_id);
    const item = this.hq.store.createItem({
      project_id: project.id, title, body, source: opts.source, outside_text: opts.outside_text ? 1 : 0,
      origin_id: opts.origin_id ?? null, priority: opts.priority ?? 0, state: 'new',
    });
    // Nobody named the project: the planner picks it, and the card says which.
    if (guessed) this.hq.store.setKv(`pick:${item.id}`, 'open');
    const fromTeam = opts.source !== 'owner' && opts.source !== 'grokbot';
    this.emit(item, 'item.created', fromTeam ? `New follow-up from ${opts.actor ?? opts.source}: ${title}` : `New: ${title}`, fromTeam ? 'notable' : 'info', { source: opts.source }, opts.actor ?? opts.source);
    void this.plan(item.id);
    return item;
  }

  // The project an ask goes to. `guessed` when nothing named one and there was a real choice:
  // it starts in the most recently active project and the planner picks properly.
  private resolveProject(text: string, id?: string): { project: Project; guessed: boolean } {
    const { store } = this.hq;
    if (id) return { project: this.project(id), guessed: false };
    const projects = store.listProjects();
    const lower = text.toLowerCase();
    const named = projects.find(p => [p.id, p.name].some(n => n && n.length > 1 && new RegExp(`(^|[^a-z0-9])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(lower)));
    if (named) return { project: named, guessed: false };
    const guessed = projects.length > 1;
    const recent = store.db.prepare('SELECT project_id FROM items ORDER BY last_event_at DESC LIMIT 1').get() as { project_id?: string } | undefined;
    if (recent?.project_id) { const p = store.getProject(recent.project_id); if (p) return { project: p, guessed }; }
    if (projects.length) return { project: projects[0], guessed };
    return { project: store.getProject('inbox') ?? store.upsertProject({ id: 'inbox', name: 'Inbox', brief: 'Anything that does not belong to a project yet.' }), guessed: false };
  }

  // Projects other than `id`, the most recently active first.
  private otherProjects(id: string, max: number): Project[] {
    const rows = this.hq.store.db.prepare('SELECT project_id, MAX(last_event_at) AS at FROM items GROUP BY project_id').all() as { project_id: string; at: string }[];
    const last = new Map(rows.map(r => [r.project_id, r.at]));
    return this.hq.store.listProjects().filter(p => p.id !== id && !p.paused)
      .sort((a, b) => (last.get(b.id) ?? '').localeCompare(last.get(a.id) ?? '') || a.name.localeCompare(b.name)).slice(0, max);
  }

  // A teammate the box can start as the planner. The practice teammate only plans when asked to (tests).
  private plannerRuns(t: TeammateConfig): boolean {
    return startable(t) && (t.adapter !== 'mock' || !!this.opts.practicePlanner);
  }

  private pickOpen(itemId: number): boolean { return this.hq.store.getKv(`pick:${itemId}`) === 'open'; }

  // Moves an item that hasn't started into another project (the planner's pick or his).
  private moveItem(item: Item, projectId: string, actor: string, why: string): Item {
    if (item.project_id === projectId) return item;
    const to = this.project(projectId);
    const from = this.hq.store.getProject(item.project_id);
    const moved = this.set(item.id, { project_id: to.id });
    this.emit(moved, 'item.moved', `#${item.id} goes to ${to.name}${from ? ` (was ${from.name})` : ''}: ${why}`, 'info', { from: item.project_id, to: to.id }, actor);
    return moved;
  }

  // Starts a planner run, or plans by heuristic when no planner can run.
  // Never rejects: everything that can go wrong is reported on the item.
  private async plan(itemId: number): Promise<void> {
    if (this.planning.has(itemId) || this.stopping) return;
    if (this.hq.store.getKv('paused') === '1') return; // planned when the box resumes
    const { settings, store } = this.hq;
    // The planner is at its usage limit: the item waits as new and is planned after the reset.
    const plannerT = teammate(settings, settings.planner.teammate);
    if (plannerT && this.plannerRuns(plannerT) && heldUntil(this.hq, plannerT.id)) return;
    // The planner isn't signed in: the item waits as new, except the one let through to check again.
    if (plannerT && this.plannerRuns(plannerT) && loginHold(this.hq, plannerT.id) && !this.takeLoginProbe(plannerT)) return;
    // The box can't start the planner as its runner user yet: the item waits as new.
    if (plannerT && this.plannerRuns(plannerT) && this.runnerWaits(plannerT)) return;
    let item = store.getItem(itemId);
    if (!item || item.state !== 'new') return;
    this.planning.add(itemId);
    try {
      const project = this.project(item.project_id);
      item = this.set(itemId, { state: 'planning' });
      const cfg = settings.planner;
      const t = teammate(settings, cfg.teammate);
      let plan: Plan | null = null;
      if (t && this.plannerRuns(t)) {
        const prompt = plannerPrompt({
          item, project, projects: store.listProjects(), team: settings.teammates.filter(x => x.enabled && (x.adapter !== 'mock' || !firstBuilder(settings) || firstBuilder(settings)?.adapter === 'mock')),
          outcomes: this.views.outcomesDigest(), lessons: store.listNotes({ project_id: project.id, kind: 'lesson', limit: 10 }),
          ownerNotes: store.listNotes({ item_id: item.id, kind: 'owner', limit: 20 }).reverse(),
          pickProject: this.pickOpen(item.id) && store.listProjects().length > 1, routing: this.routingGuidance(),
        });
        this.emit(item, 'item.planning', `Planning #${item.id}: ${item.title}`, 'info');
        try {
          const { done } = this.runner.start({
            item, project, teammate: t, role: 'planner', model: cfg.model, effort: cfg.effort, prompt,
            system: `${loadPrompt('company', this.opts.promptsDir)}\n\n${loadPrompt('planner', this.opts.promptsDir)}`,
            // (Through a runner, no folder means a scratch folder: the runner can't read the box's own.)
            cwd: project.repo_path && existsSync(project.repo_path) ? project.repo_path : runAsFor(settings, t) ? null : settings.data_dir, teamTools: true,
          });
          const { run, result } = await done;
          if (isHoldError(result.error) && !this.stopping) {
            // Wait for the planner (limit or sign-in) rather than plan without it.
            const cur = store.getItem(itemId);
            if (cur?.state === 'planning') this.set(itemId, { state: 'new' });
            return;
          }
          const raw = parsePlan(result.result_text);
          if (raw) plan = normalizePlan(raw, settings);
          else this.note(item, null, 'context', `The planner's answer couldn't be read (${result.status}${result.error ? `: ${line(result.error, 200)}` : ''}), so the box made a simple plan.`, 'box', run.id);
        } catch (err) {
          this.note(item, null, 'context', `The planner couldn't start (${err instanceof Error ? err.message : String(err)}), so the box made a simple plan.`);
        }
      }
      if (this.stopping) return;
      item = this.item(itemId);
      if (item.state !== 'planning') return; // cancelled meanwhile
      if (this.pickOpen(itemId)) {
        // He didn't name a project: the planner's pick, or say plainly that it's a guess.
        const target = plan?.project_id ? store.getProject(plan.project_id) : null;
        if (plan && target) {
          item = this.moveItem(item, target.id, settings.planner.teammate, plan.project_why ?? 'the planner judged it belongs there');
          plan = { ...plan, project_id: target.id, project_pick: 'planner' };
        } else {
          if (plan?.project_id) this.note(item, null, 'context', `The planner named a project that doesn't exist (${line(plan.project_id, 60)}), so it stays in ${this.project(item.project_id).name} for now.`);
          plan = { ...(plan ?? heuristicPlan(item, settings)), project_id: item.project_id, project_why: undefined, project_pick: 'guessed' };
        }
      }
      this.applyPlan(item, plan ?? heuristicPlan(item, settings));
    } catch (err) {
      try {
        this.boxProblem(item, 'planning', err);
        if (store.getItem(itemId)?.state === 'planning') this.set(itemId, { state: 'stuck' });
      } catch (inner) { log('error', `planning #${itemId} failed`, inner); }
    } finally {
      this.planning.delete(itemId);
    }
  }

  // Re-plans anything left new (after a pause or a restart).
  private planWaiting(): void {
    if (this.hq.store.getKv('paused') === '1') return;
    for (const i of this.hq.store.listItems({ states: ['new'], limit: 100 })) if (!this.planning.has(i.id)) void this.plan(i.id);
  }

  private applyPlan(item: Item, plan: Plan): void {
    const { settings } = this.hq;
    if (!plan.pieces.length && !(plan.kind === 'question' && plan.answer)) plan = { ...heuristicPlan(item, settings), summary: plan.summary || heuristicPlan(item, settings).summary, project_id: plan.project_id, project_why: plan.project_why, project_pick: plan.project_pick };
    const risks = [...new Set(plan.pieces.flatMap(p => p.risks ?? []))].filter(r => RISKY.includes(r));
    const single = plan.pieces[0];
    item = this.set(item.id, {
      plan, kind: plan.kind, risks,
      teammate: single?.teammate ?? null, model: single?.model ?? null, effort: single ? String(single.effort) : null,
    });

    if (plan.kind === 'question' && plan.answer) {
      item = this.set(item.id, { state: 'done', result: plan.answer });
      this.emit(item, 'item.answered', `Answered #${item.id}: ${item.title}`, 'notable', { result: line(plan.answer, 500) });
      this.updateParent(item.parent_id);
      return;
    }
    const needsHim = isRisky(risks) || !!item.outside_text || !!plan.needs_owner;
    if (!needsHim && settings.plan_autostart_seconds <= 0) { this.startPlan(item); return; }
    this.set(item.id, { state: 'waiting_owner' });
    const tName = (id: string): string => teammate(settings, id)?.name ?? id;
    const project = this.project(item.project_id);
    const where = plan.project_pick === 'planner'
      ? `In ${project.name}: the planner picked it${plan.project_why ? ` (${plan.project_why})` : ''}, since you didn't name a project.`
      : plan.project_pick === 'guessed'
        ? `In ${project.name}: a guess (the most recently active project), since you didn't name one and no planner could pick.`
        : '';
    const facts = [
      where,
      plan.summary,
      ...plan.pieces.map((p, i) => `${plan.pieces.length > 1 ? `${i + 1}. ` : ''}${tName(p.teammate)} (${p.model}, ${p.effort})${p.attempts && p.attempts > 1 ? `, ${p.attempts} attempts` : ''}: ${p.title}${p.done_when ? `. Done when ${p.done_when}` : ''}${p.risks?.length ? ` [${p.risks.join(', ')}]` : ''}`),
      plan.estimate ? `Estimate: ${plan.estimate}` : '',
      plan.needs_owner ? `Why it needs you: ${plan.needs_owner}` : '',
      item.outside_text ? 'Built from text that came from outside the team, so a reviewer will look and you merge it.' : '',
    ].filter(Boolean).join('\n');
    // When the project was picked for him, the other projects are one tap away (most recently active first).
    const elsewhere = plan.project_pick ? this.otherProjects(project.id, 4).map(p => ({ key: `project:${p.id}`, label: `Put it in ${p.name}`, effect: 'the planner plans it again there' })) : [];
    this.openCard({
      item, kind: 'plan', question: plan.project_pick ? `In ${project.name}: go ahead with ${item.title}?` : `Go ahead with: ${item.title}?`, facts,
      options: [
        { key: 'go', label: 'Go', effect: 'the team starts on it' },
        { key: 'edit', label: 'Change the plan', effect: 'your note goes to the planner' },
        { key: 'answer', label: 'Just answer', effect: 'treat it as a question' },
        ...elsewhere,
      ],
      default_key: 'go', risk: cardRisk(risks), timeout_ms: needsHim ? null : settings.plan_autostart_seconds * 1000, group_key: 'plan',
    });
  }

  // The plan is a go: one piece stays on the item, several become child items.
  private startPlan(item: Item): void {
    const plan = item.plan as PlanX | null;
    if (!plan || !plan.pieces.length) { this.set(item.id, { state: 'new' }); void this.plan(item.id); return; }
    if (plan.pieces.length === 1) {
      const p = plan.pieces[0];
      item = this.set(item.id, { state: 'queued', teammate: p.teammate, model: p.model, effort: String(p.effort) });
      this.emit(item, 'item.queued', `#${item.id} is ready for ${teammate(this.hq.settings, p.teammate)?.name ?? p.teammate}`, 'info');
    } else {
      this.set(item.id, { state: 'running' });
      for (const p of plan.pieces) {
        const child = this.hq.store.createItem({
          project_id: item.project_id, parent_id: item.id, title: p.title, body: [p.brief, p.done_when ? `Done when: ${p.done_when}` : ''].filter(Boolean).join('\n\n'),
          kind: plan.kind === 'question' ? 'research' : plan.kind, state: 'queued', source: item.source, outside_text: item.outside_text,
          plan: { kind: plan.kind, summary: p.title, pieces: [p], owner_review: plan.owner_review } as PlanX, teammate: p.teammate, model: p.model,
          effort: String(p.effort), risks: (p.risks ?? []).filter(r => RISKY.includes(r)), priority: item.priority,
        });
        this.emit(child, 'item.created', `Piece of #${item.id}: ${p.title}`, 'info', { parent_id: item.id });
      }
      this.emit(item, 'item.split', `#${item.id} split into ${plan.pieces.length} pieces`, 'info');
    }
    this.kick();
  }

  // A split item finishes when its pieces do: done when every piece is done or was called
  // off (cancelled, or undone by him) and at least one is done; failed, and so his to look
  // at, when any piece failed. A failed parent is looked at again when a piece retried on
  // its own lands, so it doesn't stay failed after the work is in.
  private updateParent(parentId: number | null): void {
    if (!parentId) return;
    const parent = this.hq.store.getItem(parentId);
    if (!parent || (parent.plan?.pieces.length ?? 0) < 2) return;
    if (FINAL_STATES.includes(parent.state) && parent.state !== 'failed') return;
    const kids = this.hq.store.listItems({ parent_id: parentId, limit: 100 });
    if (!kids.length || kids.some(k => !FINAL_STATES.includes(k.state))) return;
    const ok = kids.filter(k => k.state === 'done');
    const bad = kids.filter(k => k.state === 'failed');
    const state: ItemState = bad.length ? 'failed' : ok.length ? 'done' : 'cancelled';
    if (state === parent.state) return;
    const result = kids.map(k => `#${k.id} ${k.title}: ${k.state}${k.result ? `. ${line(k.result, 300)}` : ''}`).join('\n');
    const p = this.set(parentId, { state, result });
    if (state === 'done') this.emit(p, 'item.done', `All pieces of #${p.id} finished: ${p.title}`, 'notable');
    else if (state === 'failed') this.emit(p, 'item.failed', bad.length === kids.length ? `None of the pieces of #${p.id} landed: ${p.title}` : `${bad.length} of ${kids.length} pieces of #${p.id} didn't land, so it waits for you: ${p.title}`, 'notable', { failed: bad.map(k => k.id) });
    else this.emit(p, 'item.cancelled', `Every piece of #${p.id} was called off: ${p.title}`, 'info');
    this.updateParent(p.parent_id);
  }

  // ================= launching directly =================

  launch(o: LaunchOpts): Item {
    const project = this.project(o.project_id);
    const t = teammate(this.hq.settings, o.teammate);
    if (!t) throw new EngineError(400, `unknown teammate ${o.teammate}`);
    if (!t.enabled) throw new EngineError(409, `${t.name} is switched off in settings`);
    const kind: ItemKind = o.kind ?? 'change';
    const title = line(o.title?.trim() || o.body.trim().split('\n')[0], 90);
    if (!title) throw new EngineError(400, 'say what the work is: a title or a brief');
    const plan: PlanX = {
      kind, summary: 'Launched directly.', owner_review: !!o.review,
      pieces: [{ title, teammate: t.id, model: o.model || t.default_model, effort: o.effort || t.default_effort, brief: o.body, done_when: '', risks: [], attempts: Math.max(1, Math.min(4, o.attempts ?? 1)), review: o.review }],
    };
    const item = this.hq.store.createItem({
      project_id: project.id, title, body: o.body, kind, state: 'queued', source: 'owner', plan, teammate: t.id,
      model: plan.pieces[0].model, effort: String(plan.pieces[0].effort),
    });
    this.emit(item, 'item.created', `Launched: ${title} (${t.name}, ${item.model}, ${item.effort})`, 'info', { launched: true }, 'owner');
    this.kick();
    return item;
  }

  // ================= dispatch =================

  private workRunsActive(): Run[] {
    return this.runner.activeRuns().filter(r => r.role !== 'planner' && r.role !== 'reviewer');
  }

  private dispatch(): void {
    if (this.stopping || this.hq.store.getKv('paused') === '1') return;
    const { settings, store } = this.hq;
    const queued = store.listItems({ states: ['queued'], limit: 1000 }).sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at));
    const projects = new Map(store.listProjects().map(p => [p.id, p]));
    const missing = new Map<string, boolean>();
    for (const item of queued) {
      if (this.workRunsActive().length + this.starting.size >= settings.max_concurrent_runs) return;
      if (this.starting.has(item.id) || this.runner.activeFor(item.id).some(r => r.role !== 'reviewer') || this.groups.has(item.id)) continue;
      const project = projects.get(item.project_id);
      if (project?.paused) continue;
      // Code work never runs without its repo (it would quietly become a read-only answer).
      if (codeKind(item.kind)) {
        if (!missing.has(item.project_id)) missing.set(item.project_id, repoMissing(project));
        if (missing.get(item.project_id)) continue;
      }
      const next = this.getNext(item.id);
      const t = teammate(settings, next?.teammate ?? item.teammate) ?? firstBuilder(settings);
      if (!t || !t.enabled || t.adapter === 'pull') continue; // pull teammates claim their own work
      if (heldUntil(this.hq, t.id)) continue; // at its usage limit: waits for the reset, never a weaker stand-in
      if (this.runnerWaits(t)) continue; // the box can't start it as its runner user yet: waits, never runs as the box instead
      const busy = this.workRunsActive().filter(r => r.teammate === t.id).length + [...this.starting].filter(id => store.getItem(id)?.teammate === t.id).length;
      if (busy >= t.max_parallel) continue;
      // Not signed in: its work waits, but one item goes through every so often to check again.
      if (loginHold(this.hq, t.id) && !this.takeLoginProbe(t)) continue;
      this.starting.add(item.id);
      store.updateItem(item.id, { state: 'running', teammate: t.id });
      void this.startWork(item.id).catch(err => {
        this.boxProblem(item, 'starting a run', err);
        try { if (store.getItem(item.id)?.state === 'running' && !this.runner.activeFor(item.id).length) this.set(item.id, { state: 'stuck' }); } catch { /* reported above */ }
      }).finally(() => this.starting.delete(item.id));
    }
  }

  private async startWork(itemId: number): Promise<void> {
    const { settings, store } = this.hq;
    let item = this.item(itemId);
    const project = this.project(item.project_id);
    let next = this.getNext(itemId);
    // An undone change coming back stays asked for until it's re-applied on the new branch,
    // so a box stopped in between still brings it back when the item starts again.
    this.setNext(itemId, next?.redo ? next : null);
    const t = teammate(settings, next?.teammate ?? item.teammate) ?? firstBuilder(settings);
    if (!t) throw new Error('no teammate is switched on');
    const adapter = this.runner.adapterFor(t);
    if (!adapter) { this.set(itemId, { state: 'queued' }); return; }
    const model = next?.model ?? (t.id === item.teammate ? item.model : null) ?? t.default_model;
    const effort = atLeast(next?.effort ?? (t.id === item.teammate ? item.effort : null) ?? t.default_effort, 'low');
    item = this.set(itemId, { teammate: t.id, model, effort });

    const piece = this.piece(item);
    const branchWork = this.branchWork(item, project);
    if (branchWork && !next && item.attempts === 0 && (piece?.attempts ?? 1) > 1) return this.startGroup(item, project, piece!.attempts!);

    // Where the teammate works.
    let cwd: string | null = null;
    if (branchWork) {
      if (!item.worktree || !existsSync(item.worktree)) {
        const branch = item.branch ?? await git.freeBranch(project.repo_path!, git.branchFor(item.id, item.title));
        const out = await git.ensureWorktree(project.repo_path!, this.worktreeBase(item), project.default_branch, { branch });
        if (!out.ok) throw new Error(`could not make a worktree: ${out.stderr.trim()}`);
        this.shareForRunner(project.repo_path!, out.path);
        item = this.set(itemId, { branch, worktree: out.path });
      }
      // Re-applied once, on a branch that has nothing of its own yet (a start cut short
      // after the worktree was made comes back here with the redo still asked for).
      if (next?.redo && item.branch && await git.commitsAhead(project.repo_path!, project.default_branch, item.branch) === 0) {
        next = { ...next, body: `${next.body} ${await this.reapplyUndone(item, project, next.redo)}` };
      }
      cwd = item.worktree;
    } else if (git.isRepo(project.repo_path)) {
      const wt = `${this.worktreeBase(item)}-read`;
      const out = await git.ensureWorktree(project.repo_path!, wt, project.default_branch, { detach: true });
      if (out.ok) this.shareForRunner(project.repo_path!, out.path);
      cwd = out.ok ? out.path : project.repo_path;
    } else {
      cwd = join(settings.data_dir, 'scratch', String(item.id));
      mkdirSync(cwd, { recursive: true });
      const r = runnerInUse(settings);
      if (r) shareDir(cwd, gidOf(r.group));
    }
    if (next?.redo) this.setNext(itemId, null);

    const last = this.lastWorkRun(itemId);
    const retryText = loadPrompt('retry', this.opts.promptsDir);
    const warm = !!next?.warm && !!item.session_ref && last?.teammate === t.id && adapter.supportsResume;
    const research = !branchWork;
    const prompt = warm
      ? continuationPrompt(next!.kind, next!.body, retryText)
      : contextPack({
        item, root: this.rootOf(item), project, piece, cwd, branch: item.branch, research,
        earlier: store.listRuns({ item_id: itemId, limit: 10 }).filter(r => r.role !== 'planner' && r.role !== 'reviewer'),
        lastFailure: this.kv<string>(`lastfail:${itemId}`),
        ownerNotes: store.listNotes({ item_id: itemId, kind: 'owner', limit: 20 }).reverse(),
        reviews: store.listNotes({ item_id: itemId, kind: 'review', limit: 2 }),
        lessons: store.listNotes({ project_id: project.id, kind: 'lesson', limit: 8 }),
        teamTools: adapter.id === 'claude',
        extra: next ? continuationPrompt(next.kind, next.body, retryText) : undefined,
      });
    const role = next?.role === 'retry' ? 'retry' : research ? 'researcher' : 'builder';
    this.set(itemId, { attempts: item.attempts + 1, state: 'running' });
    const { run, done } = this.runner.start({
      item, project, teammate: t, role, model, effort, prompt, system: loadPrompt('company', this.opts.promptsDir), cwd,
      resumeSessionId: warm ? item.session_ref : null, resumeOf: warm ? last?.id ?? null : null, teamTools: true,
      repoUrl: project.remote && project.repo_path ? git.remoteUrl(project.repo_path, project.remote) : null,
    });
    this.starting.delete(itemId);
    void done.then(({ run: r, result }) => this.onWorkDone(itemId, r, result)).catch(err => this.boxProblem(item, `finishing run ${run.id}`, err));
  }

  private rootOf(item: Item): Item {
    let cur = item;
    for (let i = 0; i < 5 && cur.parent_id; i++) {
      const p = this.hq.store.getItem(cur.parent_id);
      if (!p || (p.plan?.pieces.length ?? 0) < 2) break;
      cur = p;
    }
    return cur;
  }

  // An undone change coming back: re-apply it as one commit on the item's fresh branch, so
  // the teammate starts from the whole change on today's code rather than from a branch
  // git already counts as merged (whose re-merge would conflict with the undo or drop it).
  private async reapplyUndone(item: Item, project: Project, redo: { merge_sha: string; revert_sha: string | null }): Promise<string> {
    const base = project.default_branch;
    const out = await git.reapply(item.worktree!, redo.merge_sha, redo.revert_sha);
    if (out.ok) {
      this.note(item, null, 'context', `Brought the undone change back on ${item.branch} from the current ${base} (${out.how === 'revert' ? `reverted the undo ${redo.revert_sha!.slice(0, 10)}` : `replayed merge ${redo.merge_sha.slice(0, 10)}`}).`);
      return `The box has already re-applied the whole original change on it as one commit, so it starts as it was merged. Check it still fits what's on ${base} now, and fix what made him undo it if you can tell.`;
    }
    this.note(item, null, 'context', `The undone change didn't re-apply cleanly on the current ${base}, so the teammate brings it back by hand: ${line(out.error, 300)}`);
    return `The box couldn't re-apply it cleanly on today's ${base} (${line(out.error, 300)}), so bring the change back yourself: \`git show -m --first-parent ${redo.merge_sha}\` shows what it was. Fit it to the code as it is now, and fix what made him undo it if you can tell.`;
  }

  // ================= best of N =================

  private async startGroup(item: Item, project: Project, n: number): Promise<void> {
    const { settings, store } = this.hq;
    const first = teammate(settings, item.teammate)!;
    const candidate = otherVendor(settings, first);
    const other = candidate && !heldUntil(this.hq, candidate.id) ? candidate : undefined;
    const group: Group = { itemId: item.id, members: [], decided: false };
    this.groups.set(item.id, group);
    const baseBranch = git.branchFor(item.id, item.title);
    for (let k = 0; k < n; k++) {
      const t = k % 2 === 1 && other ? other : first;
      const model = t.id === first.id ? item.model ?? t.default_model : t.models[0] ?? t.default_model;
      const effort = t.id === first.id ? item.effort ?? t.default_effort : atLeast(item.effort, 'high');
      const branch = await git.freeBranch(project.repo_path!, `${baseBranch}-a${k + 1}`);
      const out = await git.ensureWorktree(project.repo_path!, `${this.worktreeBase(item)}-a${k + 1}`, project.default_branch, { branch });
      if (!out.ok) { this.boxProblem(item, `making attempt ${k + 1}'s worktree`, out.stderr); continue; }
      const wt = out.path;
      this.shareForRunner(project.repo_path!, wt);
      const adapter = this.runner.adapterFor(t);
      if (!adapter) continue;
      const prompt = contextPack({
        item, root: this.rootOf(item), project, piece: this.piece(item), cwd: wt, branch, research: false, earlier: [], lastFailure: null,
        ownerNotes: store.listNotes({ item_id: item.id, kind: 'owner', limit: 20 }).reverse(), reviews: [],
        lessons: store.listNotes({ project_id: project.id, kind: 'lesson', limit: 8 }), teamTools: adapter.id === 'claude',
        extra: `You're one of ${n} parallel attempts at this; the checks pick the winner, and a smaller clean change wins ties.`,
      });
      const { run, done } = this.runner.start({
        item, project, teammate: t, role: 'builder', model, effort, prompt, system: loadPrompt('company', this.opts.promptsDir), cwd: wt, teamTools: true,
        repoUrl: project.remote ? git.remoteUrl(project.repo_path!, project.remote) : null,
      });
      const m: Member = { runId: run.id, teammate: t.id, model, effort, worktree: wt, branch, state: 'running', size: Number.MAX_SAFE_INTEGER };
      group.members.push(m);
      store.updateItem(item.id, { attempts: store.getItem(item.id)!.attempts + 1 });
      void done.then(({ run: r, result }) => this.onMemberDone(group, m, r, result)).catch(err => this.boxProblem(item, 'an attempt', err));
    }
    this.starting.delete(item.id);
    if (!group.members.length) { this.groups.delete(item.id); throw new Error('no attempt could start'); }
    this.emit(item, 'item.attempts', `#${item.id}: ${group.members.length} parallel attempts started`, 'info');
  }

  private async onMemberDone(group: Group, m: Member, run: Run, result: RunResult): Promise<void> {
    if (this.stopping) return;
    m.run = run;
    const item = this.item(group.itemId);
    this.sideEffects(item, run, result.handoff);
    const project = this.project(item.project_id);
    // Another attempt already won (or the item was cancelled): clean this one up.
    const lost = async (): Promise<boolean> => {
      if (this.cancelReasons.get(run.id) !== 'lost' && !group.decided && this.item(group.itemId).state !== 'cancelled') return false;
      this.cancelReasons.delete(run.id);
      m.state = 'lost';
      await git.removeWorktree(project.repo_path!, m.worktree);
      if (this.item(group.itemId).branch !== m.branch) await git.deleteBranch(project.repo_path!, m.branch);
      return true;
    };
    if (await lost()) return;
    if (result.status !== 'succeeded') { m.state = 'failed'; m.why = result.error ?? result.status; return this.decideGroup(group); }
    if (result.remote_branch && project.remote) await git.adoptRemoteBranch(m.worktree, project.remote, result.remote_branch);
    await git.commitLeftovers(m.worktree, `#${item.id}: ${line(result.handoff?.did ?? item.title, 70)}`);
    const ahead = await git.commitsAhead(project.repo_path!, project.default_branch, m.branch);
    if (await lost()) return;
    if (!ahead) { m.state = 'failed'; m.why = 'no commits'; return this.decideGroup(group); }
    m.state = 'checking';
    m.checks = await this.projectChecks(project, m.worktree);
    if (await lost()) return;
    m.size = git.diffSize(project.repo_path!, `${project.default_branch}...${m.branch}`);
    m.state = m.checks.passed ? 'passed' : 'failed';
    if (!m.checks.passed) m.why = m.checks.refused ? `the checks couldn't run as the runner: ${m.checks.refused}` : failureOutput(m.checks);
    this.note(item, null, 'check', `Attempt by ${m.teammate} (${m.model}): ${describeChecks(m.checks)}`, 'box', run.id);
    return this.decideGroup(group);
  }

  private async decideGroup(group: Group): Promise<void> {
    if (group.decided) return;
    const passed = group.members.filter(m => m.state === 'passed');
    const checking = group.members.some(m => m.state === 'checking');
    const running = group.members.filter(m => m.state === 'running');
    const item = this.item(group.itemId);
    const project = this.project(item.project_id);
    if (passed.length && !checking) {
      group.decided = true;
      const win = passed.sort((a, b) => a.size - b.size)[0];
      for (const m of running) if (this.runner.isActive(m.runId)) { this.cancelReasons.set(m.runId, 'lost'); this.runner.cancel(m.runId); }
      // Finished losers are removed here; ones still running or finishing clean themselves up.
      for (const m of group.members) if (m !== win && m.state !== 'running') {
        await git.removeWorktree(project.repo_path!, m.worktree);
        await git.deleteBranch(project.repo_path!, m.branch);
      }
      this.groups.delete(group.itemId);
      const won = this.set(item.id, { teammate: win.teammate, model: win.model, effort: win.effort, branch: win.branch, worktree: win.worktree, session_ref: win.run?.session_id ?? null, state: 'checking' });
      this.emit(won, 'item.attempt_won', `#${item.id}: ${teammate(this.hq.settings, win.teammate)?.name ?? win.teammate} (${win.model}) won of ${group.members.length} attempts`, 'info');
      this.kick();
      return this.afterChecks(won.id, win.run!, win.checks!);
    }
    if (!passed.length && !checking && !running.length) {
      group.decided = true;
      this.groups.delete(group.itemId);
      // Keep the first attempt as the item's branch; the next try works from there.
      const keep = group.members.find(m => m.run?.session_id) ?? group.members[0];
      for (const m of group.members) if (m !== keep) {
        await git.removeWorktree(project.repo_path!, m.worktree);
        await git.deleteBranch(project.repo_path!, m.branch);
      }
      const it = this.set(item.id, { teammate: keep.teammate, model: keep.model, effort: keep.effort, branch: keep.branch, worktree: keep.worktree, session_ref: keep.run?.session_id ?? null });
      // Every attempt stopped at a usage limit: nobody's work failed, it waits for the reset.
      if (group.members.every(m => isHoldError(m.why))) {
        return group.members.some(m => isLoginError(m.why)) ? this.waitForLogin(it, keep.run!) : this.waitForLimit(it, keep.run!);
      }
      return this.attemptFailed(it.id, keep.run!, `none of the ${group.members.length} attempts passed`, keep.why ?? '', 'checks');
    }
  }

  // ================= a run finished =================

  // Follow-ups and lessons are kept whatever happened to the run.
  private sideEffects(item: Item, run: Run, h: Handoff | null): void {
    if (!h) return;
    if (h.lesson) this.note(item, null, 'lesson', h.lesson, run.teammate, run.id);
    this.note(item, null, 'handoff', `did: ${h.did}\nnot done: ${h.not_done}\nunsure: ${h.unsure}\nnext: ${h.next}`, run.teammate, run.id);
    for (const f of h.follow_ups ?? []) {
      if (!f || typeof f.title !== 'string') continue;
      const project = f.project && this.hq.store.getProject(f.project) ? f.project : item.project_id;
      try {
        this.createAndPlan(line(f.title, 90), `${f.title}\n\n${f.body ?? ''}\n\n(Follow-up from #${item.id}: ${item.title})`, {
          project_id: project, source: 'teammate', actor: run.teammate, outside_text: !!item.outside_text, origin_id: item.id,
        });
      } catch (err) { log('warn', 'could not file a follow-up', err); }
    }
  }

  private async onWorkDone(itemId: number, run: Run, result: RunResult): Promise<void> {
    if (this.stopping) return;
    const reason = this.cancelReasons.get(run.id);
    this.cancelReasons.delete(run.id);
    this.quietAlarmed.delete(run.id);
    let item = this.item(itemId);
    this.sideEffects(item, run, result.handoff);
    if (reason === 'owner') return; // the owner stopped or cancelled it; the state is already set
    if (reason === 'stall') return this.afterStall(item, run);
    if (item.state !== 'running') return;

    // A question he hasn't answered yet: wait for him, then continue the same session.
    const asked = this.hq.store.listDecisions({ status: 'open', item_id: itemId }).find(d => d.kind === 'question');
    if (asked) {
      item = this.set(itemId, { state: 'waiting_owner' });
      this.emit(item, 'item.waiting', `#${itemId} waits for your answer: ${asked.question}`, 'info', { decision_id: asked.id });
      return;
    }
    // He wrote something while it was running: that goes next, in the same session.
    if (this.getNext(itemId) && result.status !== 'unverified') {
      this.set(itemId, { state: 'queued' });
      this.kick();
      return;
    }
    if (isLimitError(result.error)) return this.waitForLimit(item, run, result.limit ?? null);
    if (isLoginError(result.error)) return this.waitForLogin(item, run);
    this.hq.store.setKv(`stalls:${itemId}`, '0');
    if (result.status === 'unverified') return this.unverified(item, run, result);
    if (result.status !== 'succeeded') {
      return this.attemptFailed(itemId, run, result.error ?? result.status, `Your last run ended without finishing: ${result.error ?? result.status}`, 'retry');
    }
    return this.afterSuccess(item, run, result);
  }

  private unverified(item: Item, run: Run, result: RunResult): void {
    item = this.set(item.id, { state: 'unverified' });
    this.withdrawCards(item.id, ['unverified']);
    this.openCard({
      item, kind: 'unverified', question: `Steps were refused on #${item.id}, so I can't call it done`,
      facts: [`Refused: ${result.denials.join('; ')}`, result.handoff?.did ? `The teammate says: ${line(result.handoff.did, 400)}` : ''].filter(Boolean).join('\n'),
      options: [
        { key: 'retry', label: 'Retry with permissions fixed', effect: 'the same session tries those steps again' },
        ...(item.branch ? [{ key: 'merge', label: 'Run the checks and merge', effect: 'merges only if the checks pass; if they fail, you hear why' }] : []),
        { key: 'look', label: "I'll look myself", effect: 'leaves it as it is; open the session from the item' },
        { key: 'drop', label: 'Drop it', effect: 'cancels the item' },
      ],
      default_key: null, risk: 'reversible', data: { denials: result.denials },
    });
    this.emit(item, 'item.unverified', `#${item.id} can't be called done: ${result.denials.length} step(s) were refused`, 'notable', { denials: result.denials }, run.teammate, run.id);
  }

  private async afterSuccess(item: Item, run: Run, result: RunResult): Promise<void> {
    const project = this.project(item.project_id);
    const h = result.handoff;
    if (!item.branch || !item.worktree || !this.branchWork(item, project)) {
      // Questions and research: the answer is the result.
      const text = stripBlocks(result.result_text ?? '');
      const answer = [h?.did, text && text !== h?.did ? text : ''].filter(Boolean).join('\n\n') || 'Finished, with nothing to report.';
      item = this.set(item.id, { state: 'done', result: answer });
      this.emit(item, 'item.answered', `Answered #${item.id}: ${item.title}`, 'notable', { result: line(answer, 500) }, run.teammate, run.id);
      if (git.isRepo(project.repo_path)) void git.removeWorktree(project.repo_path, `${this.worktreeBase(item)}-read`);
      this.updateParent(item.parent_id);
      return;
    }
    if (result.remote_branch && project.remote) {
      const got = await git.adoptRemoteBranch(item.worktree, project.remote, result.remote_branch);
      if (!got.ok) this.note(item, null, 'context', `Couldn't fetch the cloud teammate's branch ${result.remote_branch}: ${got.stderr.trim()}`);
    }
    await git.commitLeftovers(item.worktree, `#${item.id}: ${line(h?.did ?? item.title, 70)}`);
    const ahead = await git.commitsAhead(project.repo_path!, project.default_branch, item.branch);
    if (!ahead) {
      if (h && NO_CHANGE.test(`${h.did} ${h.next}`)) {
        const { worktree, branch } = item;
        item = this.set(item.id, { state: 'done', result: h.did });
        this.emit(item, 'item.answered', `#${item.id} needed no change: ${line(h.did, 160)}`, 'notable', {}, run.teammate, run.id);
        await git.removeWorktree(project.repo_path!, worktree);
        await git.deleteBranch(project.repo_path!, branch);
        this.set(item.id, { worktree: null });
        this.updateParent(item.parent_id);
        return;
      }
      return this.attemptFailed(item.id, run, 'finished without committing any change',
        'Your run ended but the branch has no new commits. If a change is needed, make it and commit it; if none is, say so plainly in the handoff.', 'retry');
    }
    return this.checkStage(item.id, run);
  }

  // Checks run; a reviewer runs alongside when someone wants one.
  private async checkStage(itemId: number, run: Run): Promise<void> {
    let item = this.set(itemId, { state: 'checking' });
    const project = this.project(item.project_id);
    this.emit(item, 'item.checking', `Checking #${item.id}${project.checks.length ? `: ${project.checks.join(' && ')}` : ''}`, 'info');
    this.noteCheckEdits(item, project);
    const review = this.reviewWanted(item, run) ? this.review(item, run) : Promise.resolve(null);
    const checks = await this.projectChecks(project, item.worktree!);
    item = this.item(itemId);
    if (item.state !== 'checking') return;
    if (checks.refused) return this.holdChecks(item, run, checks.refused);
    this.hq.store.setKv(`checks_held:${itemId}`, '');
    this.note(item, null, 'check', describeChecks(checks), 'box', run.id);
    if (!checks.passed) {
      for (const r of this.runner.activeFor(itemId)) if (r.role === 'reviewer') { this.cancelReasons.set(r.id, 'checks'); this.runner.cancel(r.id); }
      return this.attemptFailed(itemId, run, `checks failed: ${checks.results.find(r => !r.ok)?.cmd}`, failureOutput(checks), 'checks');
    }
    this.emit(item, 'checks.passed', `Checks passed on #${item.id}${checks.note ? ` (${checks.note})` : ''}`, 'info');
    return this.afterChecks(itemId, run, checks, review);
  }

  private async afterChecks(itemId: number, run: Run, checks: ChecksOutcome, review?: Promise<Verdict | null>): Promise<void> {
    let item = this.item(itemId);
    const verdict = await (review ?? (this.reviewWanted(item, run) ? this.review(item, run) : Promise.resolve(null)));
    item = this.item(itemId);
    if (item.state !== 'checking') return;
    this.hq.store.setKv(`lastfail:${itemId}`, '');
    return this.mergeStage(item, run, checks, verdict);
  }

  private reviewWanted(item: Item, run: Run): boolean {
    return !!run.handoff?.review_wanted || !!item.outside_text || item.risks.includes('money') || !!(item.plan as PlanX | null)?.owner_review;
  }

  private async review(item: Item, run: Run): Promise<Verdict | null> {
    const { settings } = this.hq;
    const cfg = settings.reviewer;
    const t = teammate(settings, cfg.teammate);
    if (!t || !startable(t)) {
      this.note(item, null, 'review', `No reviewer is available (${cfg.teammate} is off), so this went without one.`);
      return null;
    }
    const money = item.risks.includes('money');
    const project = this.project(item.project_id);
    const range = `${project.default_branch}...${item.branch}`;
    const stat = git.diffstat(project.repo_path!, range);
    try {
      // A reviewer at its usage limit is waited for, never skipped or swapped for a weaker one.
      let r: Run | null = null;
      let result: RunResult | null = null;
      for (let tries = 0; tries < 3; tries++) {
        if (!(await this.waitOutLimit(t.id, item.id, ['checking']))) return null;
        const started = this.runner.start({
          item, project, teammate: t, role: 'reviewer', model: money ? cfg.money_model : cfg.model, effort: money ? cfg.money_effort : cfg.effort,
          prompt: reviewerPrompt({ item, project, run, diffstat: stat?.summary ?? '', patch: git.patch(project.repo_path!, range), checks: '', money, checkEdits: describeCheckEdits(this.checkEditsFor(item, project)) }),
          system: loadPrompt('reviewer', this.opts.promptsDir), cwd: item.worktree, teamTools: false,
        });
        ({ run: r, result } = await started.done);
        if (this.cancelReasons.get(r.id)) { this.cancelReasons.delete(r.id); return null; }
        if (!isHoldError(result.error)) break;
      }
      if (!r || !result) return null;
      if (isHoldError(result.error)) {
        const why = isLoginError(result.error) ? `couldn't sign in (${limitOwner(t, t.id)} isn't signed in on the box)` : `kept stopping at ${limitOwner(t, t.id)}'s usage limit`;
        this.note(this.item(item.id), null, 'review', `The reviewer ${why}, so there's no verdict.`, t.id, r.id);
        return null;
      }
      const v = parseVerdict(result.result_text);
      const fresh = this.item(item.id);
      if (!v) { this.note(fresh, null, 'review', `The reviewer didn't leave a verdict (${result.status}${result.error ? `: ${line(result.error, 200)}` : ''}).`, t.id, r.id); return null; }
      this.note(fresh, null, 'review', describeVerdict(v), t.id, r.id);
      this.emit(fresh, 'review.done', `${v.verdict === 'looks_good' ? 'Reviewer: looks good' : 'Reviewer has concerns'} on #${item.id}: ${line(v.summary, 140)}`, v.verdict === 'concerns' ? 'notable' : 'info', { verdict: v.verdict }, t.id, r.id);
      return v;
    } catch (err) {
      this.note(item, null, 'review', `The reviewer couldn't run: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // Merge by itself when the project allows it and nothing about it is his call; otherwise a card.
  private mergeStage(item: Item, run: Run, checks: ChecksOutcome, verdict: Verdict | null): void {
    const { settings } = this.hq;
    const project = this.project(item.project_id);
    item = this.set(item.id, { state: 'review' });
    const concerns = verdict?.verdict === 'concerns';
    if (project.merge === 'auto' && !item.outside_text && !isRisky(item.risks) && !concerns) {
      void this.doMerge(item.id, 'box').catch(err => this.boxProblem(item, 'merging', err));
      return;
    }
    const stat = git.diffstat(project.repo_path!, `${project.default_branch}...${item.branch}`);
    const h = run.handoff;
    const facts = [
      h?.did ? `What changed: ${line(h.did, 500)}` : '',
      stat ? `Diff: ${stat.summary}` : '',
      `Checks: ${checks.results.length ? `${checks.results.length} passed` : checks.note ?? 'none'}`,
      describeCheckEdits(this.kv<CheckEdit[]>(`checkedits:${item.id}`) ?? []),
      verdict ? describeVerdict(verdict) : this.reviewWanted(item, run) ? 'Reviewer: no verdict' : 'No review (the teammate judged it not needed)',
      h?.unsure && !/^nothing\.?$/i.test(h.unsure.trim()) ? `Unsure about: ${line(h.unsure, 300)}` : '',
      item.outside_text ? 'Built from text that came from outside the team, so you merge it.' : '',
    ].filter(Boolean).join('\n');
    const timeoutMin = settings.merge_card_timeout_minutes;
    this.askToMerge(item, facts, timeoutMin > 0 && !item.outside_text && !concerns ? timeoutMin * 60_000 : null);
    this.emit(item, 'item.ready', `#${item.id} is ready to merge: ${item.title}`, 'info', {}, run.teammate, run.id);
  }

  private askToMerge(item: Item, facts: string, timeoutMs: number | null): Decision {
    const project = this.project(item.project_id);
    this.withdrawCards(item.id, ['merge']);
    return this.openCard({
      item, kind: 'merge', question: `Merge #${item.id}: ${item.title}?`, facts,
      options: [
        { key: 'merge', label: 'Merge', effect: `merges into ${project.default_branch}${project.remote ? ' and pushes' : ''}` },
        { key: 'changes', label: 'Ask for changes', effect: 'your note goes to the same session' },
        { key: 'look', label: "I'll look first", effect: 'leaves it waiting' },
      ],
      default_key: 'merge', risk: cardRisk(item.risks), timeout_ms: timeoutMs, group_key: 'merge',
    });
  }

  // One merge per item at a time; the repo's queue keeps merges across items in order.
  // `force` is his explicit "merge anyway": an unverified item merges without its checks.
  private async doMerge(itemId: number, via: string, force = false): Promise<void> {
    if (this.merging.has(itemId)) return;
    this.merging.add(itemId);
    try { await this.mergeNow(itemId, via, force); } finally { this.merging.delete(itemId); }
  }

  private async mergeNow(itemId: number, via: string, force = false): Promise<void> {
    let item = this.item(itemId);
    if (item.state !== 'review' && item.state !== 'unverified') return; // moved on meanwhile
    const project = this.project(item.project_id);
    if (!item.branch || !git.isRepo(project.repo_path)) throw new EngineError(409, `#${itemId} has no branch to merge`);
    // Unverified work never went through the checks: they run now, and it merges only if they pass.
    if (item.state === 'unverified' && !force) {
      if (!(await this.checkBeforeMerge(item, project))) return;
      const fresh = this.item(itemId);
      if (fresh.state !== 'unverified') return;
      item.worktree = fresh.worktree; // it may have needed a new one to run the checks in
    }
    if (item.state === 'unverified' && force) {
      this.note(item, null, 'owner', 'Merged anyway: he chose to merge without the checks passing.', 'owner');
      if (item.worktree && existsSync(item.worktree)) await git.commitLeftovers(item.worktree, `#${item.id}: ${line(item.title, 70)}`);
    }
    // A branch with nothing new would "merge" as a no-op, and its undo would revert someone else's commit.
    const ahead = await git.commitsAhead(project.repo_path, project.default_branch, item.branch);
    let out: git.MergeOutcome;
    if (ahead > 0) out = await git.merge(project.repo_path, item.branch, project.default_branch, `Merge #${item.id}: ${item.title} (hq)`, project.remote);
    else {
      // Already on the default branch: merged by hand, or the box stopped between its merge and
      // writing it down. Either way it's done; a card that can only fail would wedge it.
      // Only when a merge commit shows it landed: a branch that never had commits looks the same otherwise.
      const landed = await git.landedMerge(project.repo_path, item.branch, project.default_branch);
      if (landed?.sha) {
        this.withdrawCards(itemId);
        const h = this.lastWorkRun(itemId, true)?.handoff;
        item = this.set(itemId, { state: 'done', merge_sha: landed.sha, result: h?.did ?? item.result ?? 'Merged.' });
        this.emit(item, 'item.merged', `#${item.id} was already on ${project.default_branch}: ${item.title}`, 'notable', { sha: landed.sha, via: 'already' });
        if (item.worktree) { await git.removeWorktree(project.repo_path, item.worktree); this.set(itemId, { worktree: null }); }
        this.updateParent(item.parent_id);
        return;
      }
      out = { ok: false, conflict: false, error: `${item.branch} has nothing that isn't already on ${project.default_branch}` };
    }
    if (!out.ok) {
      if (out.conflict) {
        this.emit(item, 'item.merge_conflict', `#${item.id} doesn't merge cleanly: ${out.error}`, 'notable');
        const run = this.lastWorkRun(itemId) ?? undefined;
        if (run) return this.attemptFailed(itemId, run, out.error, out.error, 'conflict');
      }
      this.emit(item, 'item.merge_failed', `Couldn't merge #${item.id}: ${line(out.error, 200)}`, 'notable', { error: out.error });
      // Never left in review with nothing asking: the card comes back with what went wrong.
      if (this.item(itemId).state === 'review') this.askToMerge(item, `The last try to merge didn't work: ${line(out.error, 500)}\nFix what it says (or ask for changes), then merge again.`, null);
      return;
    }
    this.withdrawCards(itemId);
    const h = this.lastWorkRun(itemId, true)?.handoff;
    item = this.set(itemId, { state: 'done', merge_sha: out.sha, result: h?.did ?? item.result ?? 'Merged.' });
    this.emit(item, 'item.merged', `Merged #${item.id}: ${item.title}`, 'notable', { sha: out.sha, via });
    if (project.remote) {
      const p = await git.push(project.repo_path, project.remote, project.default_branch, sha => rememberPush(this.hq, sha));
      if (!p.ok) this.emit(item, 'push.failed', `Merged #${item.id} locally, but pushing to ${project.remote} failed: ${line(p.stderr, 200)}`, 'notable');
    }
    if (item.worktree) { await git.removeWorktree(project.repo_path, item.worktree); this.set(itemId, { worktree: null }); }
    this.updateParent(item.parent_id);
    if (this.isTheBox(project)) {
      this.openCard({
        item, kind: 'restart', question: 'Restart the box to run the change just merged?',
        facts: `#${item.id} changed the box's own code. Running work picks up again after the restart.`,
        options: [{ key: 'restart', label: 'Restart now' }, { key: 'later', label: 'Later' }], default_key: 'restart', risk: 'reversible',
      });
    }
  }

  // The checks an unverified item skipped, run when he asks to merge it. True when it may merge.
  // When they fail it stays unverified and he gets a card with what failed; "merge anyway" stays his call.
  private async checkBeforeMerge(item: Item, project: Project): Promise<boolean> {
    let wt = item.worktree && existsSync(item.worktree) ? item.worktree : null;
    if (!wt) {
      const made = await git.ensureWorktree(project.repo_path!, this.worktreeBase(item), project.default_branch, { branch: item.branch! });
      if (!made.ok) throw new EngineError(409, `couldn't set up #${item.id}'s branch to check it: ${line(made.stderr, 200)}`);
      wt = made.path;
      this.shareForRunner(project.repo_path!, wt);
      item = this.set(item.id, { worktree: wt });
    }
    await git.commitLeftovers(wt, `#${item.id}: ${line(item.title, 70)}`);
    this.emit(item, 'item.checking', `Running the checks on #${item.id} before merging it, since it was never verified${project.checks.length ? `: ${project.checks.join(' && ')}` : ''}`, 'info', { before_merge: true });
    const checks = await this.projectChecks(project, wt);
    const fresh = this.item(item.id);
    if (checks.refused) {
      this.emit(fresh, 'item.merge_checks_failed', `Didn't merge #${item.id}: the box couldn't run its checks as ${this.hq.settings.runner.user} (${line(checks.refused, 120)}). Press Merge again once the runner is fixed.`, 'notable', { refused: checks.refused });
      return false;
    }
    this.note(fresh, null, 'check', `Before merging (it was unverified):\n${describeChecks(checks)}`);
    if (checks.passed) {
      this.emit(fresh, 'checks.passed', `Checks passed on #${item.id}${checks.note ? ` (${checks.note})` : ''}, so it merges`, 'info', { before_merge: true });
      return true;
    }
    const bad = checks.results.find(r => !r.ok)!;
    const output = failureOutput(checks);
    this.emit(fresh, 'item.merge_checks_failed', `Didn't merge #${item.id}: the checks failed (${line(bad.cmd, 80)})`, 'notable', { cmd: bad.cmd, exit: bad.exit });
    this.withdrawCards(item.id, ['unverified', 'merge']);
    this.openCard({
      item: fresh, kind: 'merge', question: `The checks failed on #${item.id}, so I didn't merge it. Merge anyway?`,
      facts: [
        `Failed: ${bad.cmd} (exit ${bad.exit ?? 'none'}, ${bad.seconds}s)`,
        `Last lines:\n${lastLines(bad.output_tail, 12)}`,
        'It was unverified because steps were refused during the run, so these checks are the only proof it works.',
        describeCheckEdits(this.checkEditsFor(fresh, project)),
      ].filter(Boolean).join('\n'),
      options: [
        { key: 'fix', label: 'Send it back to fix', effect: 'the failing output goes to the same session' },
        { key: 'merge_anyway', label: 'Merge anyway', effect: `merges into ${project.default_branch} without passing checks` },
        { key: 'look', label: "I'll look first", effect: 'leaves it as it is' },
      ],
      default_key: null, risk: cardRisk(item.risks), group_key: 'merge', data: { failure: output },
    });
    return false;
  }

  // The changed files the checks lean on (tests, their config, CI, package.json scripts).
  private checkEditsFor(item: Item, project: Project): CheckEdit[] {
    if (!item.branch || !git.isRepo(project.repo_path)) return [];
    const repo = project.repo_path;
    const names = git.gitSync(repo, ['diff', '--name-only', '--no-renames', `${project.default_branch}...${item.branch}`]);
    if (!names) return [];
    const base = git.gitSync(repo, ['merge-base', project.default_branch, item.branch])?.trim();
    const scripts = (rev: string | undefined, path: string): string | null => {
      if (!rev) return null;
      const text = git.gitSync(repo, ['show', `${rev}:${path}`]);
      if (text === null) return null;
      try { return JSON.stringify((JSON.parse(text) as { scripts?: unknown }).scripts ?? null); } catch { return 'unreadable'; }
    };
    return checkEdits(project.checks, names.split('\n').filter(Boolean), path => scripts(base, path) !== scripts(item.branch!, path));
  }

  // Said once per change on the item (a retry that touches the same files doesn't repeat it).
  private noteCheckEdits(item: Item, project: Project): void {
    const edits = this.checkEditsFor(item, project);
    const before = this.hq.store.getKv(`checkedits:${item.id}`) ?? '';
    const now = edits.length ? JSON.stringify(edits) : '';
    if (now === before) return;
    this.hq.store.setKv(`checkedits:${item.id}`, now);
    if (!edits.length) return;
    const text = describeCheckEdits(edits);
    this.note(item, null, 'check', text);
    this.emit(item, 'item.checks_edited', `#${item.id} edits the tests its checks run (${edits.length} file${edits.length === 1 ? '' : 's'})`, 'info', { files: edits });
  }

  // A project's checks in a worktree: as the runner when one is set, so a test a teammate
  // changed gets no more than the teammate had. If sudo won't start them, nothing runs as the
  // box instead: the outcome says `refused` and the runner's hold (one alarm) explains.
  private async projectChecks(project: Project, cwd: string): Promise<ChecksOutcome> {
    const as = checksRunAs(this.hq.settings);
    if (as && project.checks.length) {
      const held = runnerHoldFor(this.hq, as.user);
      if (held || this.runnerChecking.has(as.user)) return { passed: false, results: [], refused: held?.message ?? `the box is still checking that it can start the checks as ${as.user}` };
    }
    const out = await runChecks(project.checks, cwd, CHECK_TIMEOUT_MS, as);
    if (as && out.refused) this.noteRunner(as, out.refused);
    return out;
  }

  // Checks the box couldn't start as the runner: the item waits in `checking` (the teammate's
  // work is done and isn't redone), and they run again when the runner check passes.
  private holdChecks(item: Item, run: Run, why: string): void {
    for (const r of this.runner.activeFor(item.id)) if (r.role === 'reviewer') { this.cancelReasons.set(r.id, 'checks'); this.runner.cancel(r.id); }
    if (this.hq.store.getKv(`checks_held:${item.id}`)) return;
    this.hq.store.setKv(`checks_held:${item.id}`, String(run.id));
    this.emit(item, 'item.waiting', `#${item.id}'s checks wait until the box can run them as ${this.hq.settings.runner.user}: ${line(why, 160)}`, 'info', { checks_held: true });
  }

  private releaseHeldChecks(): void {
    for (const item of this.hq.store.listItems({ states: ['checking'], limit: 1000 })) {
      if (!this.hq.store.getKv(`checks_held:${item.id}`)) continue;
      const run = this.lastWorkRun(item.id, true);
      if (!run || !item.worktree || !existsSync(item.worktree)) continue;
      this.hq.store.setKv(`checks_held:${item.id}`, '');
      void this.checkStage(item.id, run).catch(err => this.boxProblem(item, 'checks', err));
    }
  }

  // One more try, smarter each time: same session first, then the other vendor, then give up honestly.
  private attemptFailed(itemId: number, run: Run, why: string, output: string, kind: NextKind): void {
    const { settings } = this.hq;
    let item = this.item(itemId);
    item = this.set(itemId, { failures: item.failures + 1 });
    if (output) this.setKv(`lastfail:${itemId}`, tail(output, 12_000));
    this.emit(item, 'item.attempt_failed', `#${item.id} try ${item.failures} didn't land: ${line(why, 160)}`, 'info', { failures: item.failures }, run.teammate, run.id);
    if (item.failures >= settings.retry.give_up_after) {
      item = this.set(itemId, { state: 'failed', result: `Gave up after ${item.failures} tries. Last problem: ${line(why, 400)}` });
      this.emit(item, 'item.failed', `Gave up on #${item.id} after ${item.failures} tries: ${line(why, 160)}`, 'notable', { why });
      this.updateParent(item.parent_id);
      return;
    }
    const t = teammate(settings, item.teammate);
    const canResume = !!t && !!this.runner.adapterFor(t)?.supportsResume && !!run.session_id;
    let next: Next;
    if (item.failures < settings.retry.switch_vendor_after) {
      next = { kind, body: output, role: 'retry', warm: settings.retry.same_session_first && canResume };
    } else {
      const switched = this.hq.store.getKv(`switched:${itemId}`) === '1';
      const ov = switched ? undefined : otherVendor(settings, t);
      if (ov) {
        this.hq.store.setKv(`switched:${itemId}`, '1');
        next = { kind, body: output, role: 'retry', warm: false, teammate: ov.id, model: ov.models[0] ?? ov.default_model, effort: atLeast(item.effort, 'high') };
        this.emit(item, 'item.switched', `#${item.id} goes to ${ov.name} (${next.model}) for a fresh angle after ${item.failures} tries`, 'info');
      } else {
        next = { kind, body: output, role: 'retry', warm: canResume, effort: strongerEffort(item.effort) };
      }
    }
    this.setNext(itemId, next);
    this.set(itemId, { state: 'queued' });
    this.kick();
  }

  // ================= usage limits =================

  // A teammate hit its usage limit: hold its work until the reset (never hand it to a weaker
  // model), tell him once per limit window, and let everyone else keep going.
  private noteLimit(t: TeammateConfig, hit: LimitHit): void {
    const { store, settings } = this.hq;
    const held = settings.teammates.filter(x => x.id === t.id || sameAccount(x, t));
    const already = held.some(x => heldUntil(this.hq, x.id));
    let until = hit.resets_at;
    for (const x of held) {
      const cur = heldUntil(this.hq, x.id);
      if (cur && Date.parse(cur) > Date.parse(until)) until = cur;
    }
    for (const x of held) {
      store.setKv(`limit:${x.id}`, until);
      this.armLimitTimer(x.id, until);
    }
    if (already) return; // this window was already announced
    const ids = new Set(held.map(x => x.id));
    const waiting = store.listItems({ states: ['new', 'queued', 'running'], limit: 5000 })
      .filter(i => (i.state === 'new' ? ids.has(settings.planner.teammate) : !!i.teammate && ids.has(i.teammate)));
    const n = Math.max(1, waiting.length);
    const when = clockWords(until, settings.timezone);
    this.hq.bus.emit({
      type: 'limit.reached', importance: 'notable', actor: 'box',
      summary: `${limitOwner(t, t.id)}'s limit is reached: ${n} item${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} until ${when}${hit.parsed ? '' : ' (estimated)'}`,
      data: { teammates: [...ids], resets_at: until, items: n, estimated: !hit.parsed, message: hit.message },
    });
  }

  // The item goes back in the queue as it was: same teammate, same model, warm when it can be.
  private waitForLimit(item: Item, run: Run, hit: LimitHit | null = null): void {
    const t = teammate(this.hq.settings, run.teammate);
    if (t && !heldUntil(this.hq, t.id)) this.noteLimit(t, hit ?? { message: 'usage limit', resets_at: new Date(Date.now() + 3600_000).toISOString(), parsed: false });
    const until = heldUntil(this.hq, run.teammate);
    this.setNext(item.id, { kind: 'limit', body: '', warm: !!run.session_id, role: run.role === 'retry' ? 'retry' : 'builder', teammate: run.teammate });
    const it = this.set(item.id, { state: 'queued', teammate: run.teammate });
    const who = limitOwner(t, run.teammate);
    this.emit(it, 'item.waiting_limit', `#${item.id} waits for ${who}'s limit to reset${until ? ` at ${clockWords(until, this.hq.settings.timezone)}` : ''}`, 'info', { resets_at: until }, 'box', run.id);
    this.kick();
  }

  private armLimitTimer(id: string, until: string): void {
    const old = this.limitTimers.get(id);
    if (old) clearTimeout(old);
    const ms = Math.min(Math.max(0, Date.parse(until) - Date.now()) + 100, 2_147_000_000);
    const timer = setTimeout(() => { this.limitTimers.delete(id); this.tick(); }, ms);
    timer.unref();
    this.limitTimers.set(id, timer);
  }

  // Holds whose time has come are lifted; their work starts again in this same tick.
  private clearLimits(): void {
    const { store, settings } = this.hq;
    const lifted: TeammateConfig[] = [];
    for (const t of settings.teammates) {
      const v = store.getKv(`limit:${t.id}`);
      if (!v || heldUntil(this.hq, t.id)) continue;
      store.setKv(`limit:${t.id}`, '');
      lifted.push(t);
    }
    const said = new Set<string>();
    for (const t of lifted) {
      const who = limitOwner(t, t.id);
      if (said.has(who)) continue;
      said.add(who);
      const ids = new Set(lifted.filter(x => limitOwner(x, x.id) === who).map(x => x.id));
      const n = store.listItems({ states: ['new', 'queued'], limit: 5000 })
        .filter(i => (i.state === 'new' ? ids.has(settings.planner.teammate) : !!i.teammate && ids.has(i.teammate))).length;
      this.hq.bus.emit({ type: 'limit.reset', importance: 'info', actor: 'box', summary: `${who}'s limit has reset${n ? `; ${n} item${n === 1 ? '' : 's'} pick${n === 1 ? 's' : ''} up again` : ''}`, data: { teammates: [...ids] } });
    }
  }

  // Waits while a teammate is at its limit. False if the box stopped or the item moved on meanwhile.
  private async waitOutLimit(teammateId: string, itemId: number, states: string[]): Promise<boolean> {
    for (;;) {
      if (this.stopping) return false;
      if (!states.includes(this.hq.store.getItem(itemId)?.state ?? '')) return false;
      const until = heldUntil(this.hq, teammateId);
      if (!until) {
        const t = teammate(this.hq.settings, teammateId);
        if (!t || ((!loginHold(this.hq, teammateId) || this.takeLoginProbe(t)) && !this.runnerWaits(t))) return true;
      }
      const ms = until ? Math.min(Math.max(50, Date.parse(until) - Date.now() + 100), 30_000) : 30_000;
      await new Promise<void>(r => { const t = setTimeout(r, ms); t.unref(); });
    }
  }

  // ================= not signed in =================

  // Teammates on the same login: same tool, same config, and the same user it runs as
  // (a runner's Claude has its own ~/.claude, so its sign-in is its own).
  private loginGroup(t: TeammateConfig): TeammateConfig[] {
    const { settings } = this.hq;
    const user = (x: TeammateConfig): string => runAsFor(settings, x)?.user ?? '';
    return settings.teammates.filter(x => x.id === t.id || (sameAccount(x, t) && user(x) === user(t)));
  }

  private recheckMs(): number { return this.opts.loginRecheckMs ?? LOGIN_RECHECK_MS; }

  // A run failed because its tool isn't signed in on the box: hold that login's work (never
  // hand it to someone weaker), say so once, and let one item through now and then to check.
  private noteLogin(t: TeammateConfig, message: string): void {
    const { store, settings } = this.hq;
    const group = this.loginGroup(t);
    const already = group.some(x => loginHold(this.hq, x.id));
    const now = Date.now();
    const recheck = new Date(now + this.recheckMs()).toISOString();
    for (const x of group) {
      const cur = loginHold(this.hq, x.id);
      const h: LoginHold = { since: cur?.since ?? new Date(now).toISOString(), recheck_at: recheck, message };
      store.setKv(`login:${x.id}`, JSON.stringify(h));
    }
    if (already) return; // this window was already announced
    const ids = new Set(group.map(x => x.id));
    const waiting = store.listItems({ states: ['new', 'queued', 'running', 'checking'], limit: 5000 })
      .filter(i => (i.state === 'new' ? ids.has(settings.planner.teammate) : !!i.teammate && ids.has(i.teammate))).length;
    this.hq.bus.emit({
      type: 'login.needed', importance: 'alarm', actor: 'box',
      summary: `${loginAdvice(t, t.id, runAsFor(settings, t)?.user)}${waiting ? ` ${waiting} item${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''} for it.` : ''}`,
      data: { teammates: [...ids], items: waiting, message, recheck_minutes: Math.round(this.recheckMs() / 60_000) },
    });
  }

  // True when work for this teammate may start now: it isn't held, or it's time for the one check.
  private takeLoginProbe(t: TeammateConfig): boolean {
    const h = loginHold(this.hq, t.id);
    if (!h) return true;
    if (Date.parse(h.recheck_at) > Date.now()) return false;
    const next = new Date(Date.now() + this.recheckMs()).toISOString();
    for (const x of this.loginGroup(t)) {
      const cur = loginHold(this.hq, x.id);
      if (cur) this.hq.store.setKv(`login:${x.id}`, JSON.stringify({ ...cur, recheck_at: next }));
    }
    log('info', `checking whether ${limitOwner(t, t.id)} is signed in again`);
    return true;
  }

  // A run got through (or he resumed or retried): the hold is lifted and the work picks up.
  private clearLogin(t: TeammateConfig, why: 'signed_in' | 'owner'): void {
    const { store, settings } = this.hq;
    const group = this.loginGroup(t).filter(x => loginHold(this.hq, x.id));
    if (!group.length) return;
    for (const x of group) store.setKv(`login:${x.id}`, '');
    const ids = new Set(group.map(x => x.id));
    const n = store.listItems({ states: ['new', 'queued'], limit: 5000 })
      .filter(i => (i.state === 'new' ? ids.has(settings.planner.teammate) : !!i.teammate && ids.has(i.teammate))).length;
    const who = limitOwner(t, t.id);
    this.hq.bus.emit({
      type: 'login.cleared', importance: 'info', actor: why === 'owner' ? 'owner' : 'box',
      summary: why === 'signed_in'
        ? `${who} is signed in again${n ? `; ${n} item${n === 1 ? '' : 's'} pick${n === 1 ? 's' : ''} up again` : ''}`
        : `Trying ${who} again now${n ? ` (${n} item${n === 1 ? '' : 's'} waiting)` : ''}`,
      data: { teammates: [...ids], why },
    });
    this.kick();
  }

  private clearAllLogins(why: 'signed_in' | 'owner'): void {
    const said = new Set<string>();
    for (const t of this.hq.settings.teammates) {
      if (said.has(t.id) || !loginHold(this.hq, t.id)) continue;
      for (const x of this.loginGroup(t)) said.add(x.id);
      this.clearLogin(t, why);
    }
  }

  // The item goes back in the queue as it was: same teammate, same model, warm when it can be.
  private waitForLogin(item: Item, run: Run): void {
    const t = teammate(this.hq.settings, run.teammate);
    const message = run.error?.replace(/^login:\s*/, '') ?? 'not signed in';
    const r = t ? runAsFor(this.hq.settings, t) : null;
    const sudo = !!r && !!sudoRefusal(message);
    if (t && sudo) { if (!runnerHold(this.hq, t.id)) this.noteRunner(r!, message); }
    else if (t && !loginHold(this.hq, t.id)) this.noteLogin(t, message);
    this.setNext(item.id, { kind: 'login', body: '', warm: !!run.session_id, role: run.role === 'retry' ? 'retry' : 'builder', teammate: run.teammate });
    const it = this.set(item.id, { state: 'queued', teammate: run.teammate });
    this.emit(it, 'item.waiting_login', sudo
      ? `#${item.id} waits until the box can start ${t?.name ?? run.teammate} as ${r!.user}`
      : `#${item.id} waits until ${limitOwner(t, run.teammate)} is signed in on the box`, 'info', {}, 'box', run.id);
    this.kick();
  }

  // ================= teammates as another user =================

  // Does this teammate's work wait because the box can't (yet) start it as its runner user?
  private runnerWaits(t: TeammateConfig): boolean {
    const r = runAsFor(this.hq.settings, t);
    return !!r && (this.runnerChecking.has(r.user) || !!runnerHoldFor(this.hq, r.user));
  }

  // The worktree (and its corner of the repo's git folder) shared with the runner's group.
  private shareForRunner(repo: string, wt: string): void {
    const r = runnerInUse(this.hq.settings) ?? checksRunAs(this.hq.settings);
    if (!r) return;
    const gid = gidOf(r.group);
    try {
      shareParents(this.hq.settings.data_dir, wt, gid);
      shareWorktree(repo, wt, gid);
    } catch (err) { log('warn', `could not share ${wt} with ${r.user}`, err); }
  }

  // Each runner user (usually one) with what its teammates start.
  private runnerUsers(): Map<string, { r: RunAs; bins: string[]; teammates: TeammateConfig[] }> {
    const out = new Map<string, { r: RunAs; bins: string[]; teammates: TeammateConfig[] }>();
    for (const t of this.hq.settings.teammates) {
      if (!t.enabled) continue;
      const r = runAsFor(this.hq.settings, t);
      if (!r) continue;
      const cur = out.get(r.user) ?? { r, bins: [], teammates: [] };
      cur.bins.push(runnerBin(t));
      cur.teammates.push(t);
      out.set(r.user, cur);
    }
    // The checks run as the runner too, through its shell.
    const c = checksRunAs(this.hq.settings);
    if (c) {
      const cur = out.get(c.user) ?? { r: c, bins: [], teammates: [] };
      cur.bins.push(c.shell);
      out.set(c.user, cur);
    }
    return out;
  }

  // Can the box start each runner user's teammates? Their work waits while it checks, and
  // after a failed check until a later one passes (every 15 minutes, or on Resume).
  private checkRunners(): void {
    for (const [user, u] of this.runnerUsers()) {
      if (this.runnerChecking.has(user)) continue;
      this.runnerChecking.add(user);
      void checkRunner(u.r, u.bins, this.hq.settings.data_dir)
        .then(res => { this.runnerChecking.delete(user); if (res.ok) this.clearRunner(user); else this.noteRunner(u.r, res.message); })
        .catch(err => this.noteRunner(u.r, err instanceof Error ? err.message : String(err)))
        .finally(() => { this.runnerChecking.delete(user); this.kick(); });
    }
  }

  private recheckRunners(): void {
    for (const user of this.runnerUsers().keys()) {
      const h = runnerHoldFor(this.hq, user);
      if (h && Date.parse(h.recheck_at) <= Date.now()) { this.checkRunners(); return; }
    }
  }

  // The box can't start teammates as `r.user`: their work waits (never runs as the box
  // instead), and he hears it once, calmly, with the line sudo needs.
  private noteRunner(r: RunAs, message: string): void {
    const { store } = this.hq;
    const cur = runnerHoldFor(this.hq, r.user);
    const h: RunnerHold = { since: cur?.since ?? new Date().toISOString(), recheck_at: new Date(Date.now() + this.recheckMs()).toISOString(), message };
    store.setKv(`runner:${r.user}`, JSON.stringify(h));
    if (cur) return;
    const u = this.runnerUsers().get(r.user);
    const names = [...(u?.teammates.map(t => t.name) ?? []), ...(checksRunAs(this.hq.settings)?.user === r.user ? ['the checks'] : [])];
    const ids = new Set(u?.teammates.map(t => t.id) ?? []);
    const waiting = store.listItems({ states: ['new', 'queued'], limit: 5000 })
      .filter(i => (i.state === 'new' ? ids.has(this.hq.settings.planner.teammate) : !!i.teammate && ids.has(i.teammate))).length;
    let me = 'hq';
    try { me = userInfo().username; } catch { /* keep hq */ }
    const bins = [...new Set((u?.bins ?? []).map(b => resolveBin(b)))].map(b => (b.startsWith('/') ? b : `<path to ${b}>`));
    const line = `${me} ALL=(${r.user}) NOPASSWD:SETENV: ${[...bins, r.pkill].join(', ')}`;
    const mins = Math.max(1, Math.round(this.recheckMs() / 60_000));
    this.hq.bus.emit({
      type: 'runner.unavailable', importance: 'alarm', actor: 'box',
      summary: `The box can't start ${names.join(' and ') || 'teammates'} as ${r.user} yet, so ${waiting ? `${waiting} item${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''}` : 'their work waits'}; nothing runs as the box instead. Why: ${message}. It needs this line in /etc/sudoers.d/${r.user} (deploy/install.sh --runner writes it): ${line}. Then press Resume, or wait for the next check (every ${mins} minute${mins === 1 ? '' : 's'}).`,
      data: { user: r.user, teammates: [...ids], items: waiting, message, sudoers: line },
    });
  }

  private clearRunner(user: string): void {
    // Checks that waited only for this check to finish (no hold was ever set) go now too.
    if (!runnerHoldFor(this.hq, user)) { this.releaseHeldChecks(); return; }
    this.hq.store.setKv(`runner:${user}`, '');
    this.hq.bus.emit({ type: 'runner.ok', importance: 'info', actor: 'box', summary: `Teammates start as ${user} again; their work picks up`, data: { user } });
    this.releaseHeldChecks();
    this.kick();
  }

  // ================= what keeps work from moving =================

  // A project whose repo isn't where the settings say: said once, calmly, and again once it's back.
  private checkRepos(): void {
    const { store } = this.hq;
    for (const p of store.listProjects()) {
      if (!p.repo_path) continue;
      const key = `repo_missing:${p.id}`;
      const said = store.getKv(key);
      const missing = repoMissing(p);
      if (missing && said !== p.repo_path) {
        store.setKv(key, p.repo_path);
        const waiting = store.listItems({ project_id: p.id, states: ['queued'], limit: 1000 }).filter(i => codeKind(i.kind)).length;
        this.hq.bus.emit({
          type: 'project.repo_missing', importance: 'notable', actor: 'box', project_id: p.id,
          summary: `${p.name}: there's no git repo at ${p.repo_path}, so code work for it waits${waiting ? ` (${waiting} item${waiting === 1 ? '' : 's'})` : ''}. Clone it there or change the path in Projects.`,
          data: { repo_path: p.repo_path },
        });
      } else if (!missing && said) {
        store.setKv(key, '');
        this.hq.bus.emit({ type: 'project.repo_found', importance: 'info', actor: 'box', project_id: p.id, summary: `${p.name}: found the repo at ${p.repo_path}` });
        this.kick();
      }
    }
  }

  // Items in a state that only a card or a run can move, with neither: bring back what moves them.
  // `graceMs` leaves alone anything that changed just now (an answer or a merge may be on its way).
  private rescue(graceMs = 60_000): void {
    const { store } = this.hq;
    const cutoff = new Date(Date.now() - graceMs).toISOString();
    for (const item of store.listItems({ states: ['review', 'waiting_owner'], limit: 1000 })) {
      if (item.updated_at > cutoff || this.merging.has(item.id) || this.planning.has(item.id)) continue;
      if (store.listDecisions({ status: 'open', item_id: item.id, limit: 1 }).length) continue;
      if (this.runner.activeFor(item.id).length) continue;
      const project = store.getProject(item.project_id);
      if (item.state === 'review') {
        // "I'll look first" means it waits for him on purpose.
        const lastMerge = store.listDecisions({ item_id: item.id, limit: 20 }).find(d => d.kind === 'merge');
        if (lastMerge?.status === 'answered' && lastMerge.answer === 'look') continue;
        if (!item.branch || !git.isRepo(project?.repo_path)) {
          this.set(item.id, { state: 'stuck' });
          this.emit(item, 'item.stuck', `#${item.id} was ready to merge but its branch is gone; it waits for you`, 'notable');
          continue;
        }
        // Never asked about it: the box was merging it by itself (merge on green) when it stopped.
        if (!lastMerge && project?.merge === 'auto') {
          void this.doMerge(item.id, 'box').catch(err => this.boxProblem(item, 'merging', err));
          continue;
        }
        // He already said merge to this work and the box stopped before it finished: finish it.
        // Only once per answer (a merge that keeps failing comes back to him as a card), and
        // only when that answer came after the work it merges (newer work needs a new yes).
        const work = this.lastWorkRun(item.id, true);
        if (lastMerge?.status === 'answered' && (lastMerge.answer === 'merge' || lastMerge.answer === 'merge_anyway')
          && (!work?.ended_at || lastMerge.created_at >= work.ended_at) && store.getKv(`remerge:${lastMerge.id}`) !== '1') {
          store.setKv(`remerge:${lastMerge.id}`, '1');
          this.emit(item, 'item.merge_resumed', `Finishing the merge of #${item.id} you approved before the box stopped`, 'info', { decision_id: lastMerge.id });
          void this.doMerge(item.id, lastMerge.answered_via ?? 'desk', lastMerge.answer === 'merge_anyway').catch(err => this.boxProblem(item, 'merging', err));
          continue;
        }
        const h = work?.handoff;
        this.askToMerge(item, [h?.did ? `What changed: ${line(h.did, 500)}` : '', 'Asked again: the earlier card was answered but the merge never finished.'].filter(Boolean).join('\n'), null);
        continue;
      }
      // waiting_owner with nothing open: before any run, the plan card comes back; after, the work carries on.
      const worked = store.listRuns({ item_id: item.id, limit: 50 }).some(r => r.role !== 'planner');
      if (!worked && item.plan) { this.applyPlan(item, item.plan); continue; }
      if (!worked) { this.set(item.id, { state: 'new' }); void this.plan(item.id); continue; }
      this.continueWith(item, 'answer', 'Your question was answered; the answer is in the notes on this item (read it with item_context). Carry on.');
    }
  }

  // ================= heartbeat =================

  private heartbeat(): void {
    const stallMs = this.hq.settings.stall_minutes * 60_000;
    for (const r of this.runner.activeRuns()) {
      const last = this.runner.lastOutput(r.id) ?? Date.parse(r.last_output_at);
      if (Date.now() - last < stallMs || this.quietAlarmed.has(r.id)) continue;
      this.quietAlarmed.add(r.id);
      const item = this.hq.store.getItem(r.item_id);
      const name = teammate(this.hq.settings, r.teammate)?.name ?? r.teammate;
      this.emit(item, 'teammate.quiet', `${name} has been quiet for ${Math.round((Date.now() - last) / 60_000)} min on #${r.item_id}; stopping it and trying again`, 'alarm', { minutes: Math.round((Date.now() - last) / 60_000) }, 'box', r.id);
      if (r.role === 'builder' || r.role === 'retry' || r.role === 'researcher') {
        if (item && !this.groups.has(item.id)) {
          const n = Number(this.hq.store.getKv(`stalls:${item.id}`) ?? 0) + 1;
          this.hq.store.setKv(`stalls:${item.id}`, String(n));
          this.set(item.id, { state: 'stuck' });
          this.cancelReasons.set(r.id, 'stall');
        }
      }
      this.runner.cancel(r.id);
    }
  }

  private afterStall(item: Item, run: Run): void {
    const { settings } = this.hq;
    if (item.state !== 'stuck') return;
    const n = Number(this.hq.store.getKv(`stalls:${item.id}`) ?? 1);
    const t = teammate(settings, item.teammate);
    const mins = settings.stall_minutes;
    if (n <= 1) {
      this.setNext(item.id, { kind: 'stall', body: `It had no output for ${mins} minutes.`, role: 'retry', warm: !!run.session_id });
    } else if (n === 2) {
      const ov = otherVendor(settings, t);
      this.setNext(item.id, ov
        ? { kind: 'stall', body: `The last teammate went quiet twice.`, role: 'retry', warm: false, teammate: ov.id, model: ov.models[0] ?? ov.default_model, effort: atLeast(item.effort, 'high') }
        : { kind: 'stall', body: `It went quiet twice.`, role: 'retry', warm: false });
    } else {
      this.emit(item, 'item.stuck', `#${item.id} keeps going quiet; it waits for you`, 'notable');
      return;
    }
    this.set(item.id, { state: 'queued' });
    this.kick();
  }

  // Work for Duet or Muse that nobody picked up, or that was claimed and never handed back, for a day.
  private waitingLong(): void {
    for (const i of this.hq.store.listItems({ states: ['queued', 'running'], limit: 1000 })) {
      const t = teammate(this.hq.settings, i.teammate);
      if (t?.adapter !== 'pull' || Date.now() - Date.parse(i.updated_at) < WAITING_LONG_MS) continue;
      const key = `waitlong:${i.id}:${i.state}`;
      if (this.hq.store.getKv(key)) continue;
      if (i.state === 'running' && !this.hq.store.listRuns({ item_id: i.id, statuses: ['running'], limit: 5 }).some(r => r.adapter === 'pull')) continue;
      this.hq.store.setKv(key, '1');
      this.emit(i, 'item.waiting_long', i.state === 'queued'
        ? `#${i.id} has waited over a day for ${t.name} to pick it up: ${i.title}`
        : `${t.name} took #${i.id} over a day ago and hasn't handed it back: ${i.title}`, 'notable');
    }
  }

  // ================= his answers =================

  answer(decision_id: number, key: string, note: string | null, via: 'desk' | 'grokbot' | 'api' | 'timer'): Decision {
    const { store } = this.hq;
    const d = store.getDecision(decision_id);
    if (!d) throw new EngineError(404, `decision ${decision_id} not found`);
    if (d.status !== 'open') throw new EngineError(409, `that card was already ${d.status}`);
    const opt = d.options.find(o => o.key === key);
    if (!opt) throw new EngineError(400, `"${key}" isn't one of the choices`);
    if (via === 'timer' && d.risk !== 'reversible') throw new EngineError(409, 'only reversible cards act by themselves');
    const clean = note?.trim() ? note.trim() : null;
    const updated = store.updateDecision(d.id, { status: 'answered', answer: key, answer_note: clean, answered_via: via, answered_at: new Date().toISOString() });
    const t = this.cardTimers.get(d.id);
    if (t) { clearTimeout(t); this.cardTimers.delete(d.id); }
    this.hq.bus.emit({
      type: 'decision.answered', importance: 'info', actor: via === 'timer' ? 'box' : 'owner', project_id: d.project_id, item_id: d.item_id,
      summary: via === 'timer' ? `Went ahead with "${opt.label}" (no answer in time): ${d.question}` : `You chose "${opt.label}": ${d.question}`,
      data: { decision_id: d.id, key, via },
    });
    try { this.applyAnswer(updated, key, clean); } catch (err) { this.boxProblem(d.item_id ? store.getItem(d.item_id) : null, 'acting on your answer', err); }
    return updated;
  }

  private applyAnswer(d: Decision, key: string, note: string | null): void {
    const item = d.item_id ? this.hq.store.getItem(d.item_id) : null;
    if (note && item && d.kind !== 'question') this.note(item, null, 'owner', note, 'owner');
    switch (d.kind) {
      case 'plan': {
        if (!item || item.state !== 'waiting_owner') return;
        if (key === 'go') return this.startPlan(item);
        if (key === 'edit') { this.set(item.id, { state: 'new' }); void this.plan(item.id); return; }
        if (key.startsWith('project:')) {
          // His pick: it stays where he put it, and the planner plans it again there.
          const to = this.hq.store.getProject(key.slice('project:'.length));
          if (!to) return;
          this.hq.store.setKv(`pick:${item.id}`, 'his');
          this.moveItem(item, to.id, 'owner', 'you moved it');
          this.set(item.id, { state: 'new', plan: null });
          void this.plan(item.id);
          return;
        }
        if (key === 'answer') {
          const plan = item.plan;
          if (plan?.answer) { this.applyPlan({ ...item, kind: 'question' }, { ...plan, kind: 'question', pieces: [] }); return; }
          const q = heuristicPlan({ ...item, body: item.body.trim().endsWith('?') ? item.body : `${item.body}?` }, this.hq.settings);
          const it = this.set(item.id, { kind: 'question', plan: q, risks: [] });
          return this.startPlan(it);
        }
        return;
      }
      case 'merge': {
        if (!item || (item.state !== 'review' && item.state !== 'unverified')) return;
        if (key === 'merge' || key === 'merge_anyway') { void this.doMerge(item.id, d.answered_via ?? 'desk', key === 'merge_anyway').catch(err => this.boxProblem(item, 'merging', err)); return; }
        if (key === 'changes') return this.continueWith(item, 'owner', note ?? 'Have another critical look at this before it merges.');
        if (key === 'fix') return this.continueWith(item, 'checks', [this.kv<{ failure?: string }>(`card:${d.id}`)?.failure ?? 'The checks failed when he tried to merge this.', note ? `His note: ${note}` : ''].filter(Boolean).join('\n\n'));
        return; // look: stays waiting for him
      }
      case 'unverified': {
        if (!item) return;
        if (key === 'retry') return this.continueWith(item, 'denied', (this.kv<{ denials: string[] }>(`card:${d.id}`)?.denials ?? []).join('; '));
        if (key === 'merge' && item.state === 'unverified') { void this.doMerge(item.id, d.answered_via ?? 'desk').catch(err => this.boxProblem(item, 'merging', err)); return; }
        if (key === 'drop') { this.itemAction(item.id, 'cancel', null); return; }
        return;
      }
      case 'restart':
        if (key === 'restart') requestRestart('the owner restarted the box after a merge');
        return;
      case 'question': {
        const opt = d.options.find(o => o.key === key);
        const text = `Q: ${d.question}\nA: ${opt?.label ?? key}${note ? `\n${note}` : ''}`;
        this.note(item, d.project_id, 'owner', text, 'owner');
        if (!item) return;
        const t = teammate(this.hq.settings, d.asked_by);
        if (!t || t.adapter === 'pull' || !startable(t)) {
          // Pull teammates read the note when they next look. If the item stopped to wait for
          // this answer, it goes back to whoever has it so it isn't left waiting on nothing.
          if (item.state === 'waiting_owner' && !this.hq.store.listDecisions({ status: 'open', item_id: item.id }).length) {
            this.continueWith(item, 'answer', `${d.question}\n\nHis answer: ${opt?.label ?? key}${note ? `\n\n${note}` : ''}`);
          }
          return;
        }
        if (this.runner.activeFor(item.id).some(r => r.role !== 'reviewer' && r.role !== 'planner')) {
          this.setNext(item.id, { kind: 'answer', body: `${opt?.label ?? key}${note ? `\n\n${note}` : ''}`, role: 'builder', warm: true, teammate: t.id });
          return;
        }
        return this.continueWith(item, 'answer', `${d.question}\n\nHis answer: ${opt?.label ?? key}${note ? `\n\n${note}` : ''}`, t.id);
      }
      case 'other': {
        const routing = this.kv<{ type: string; look: RoutingLook; week: string }>(`card:${d.id}`);
        if (routing?.type === 'routing') return this.answerRouting(d, key, note, routing.look, routing.week);
        const data = this.kv<{ type: string; project_id: string; before: string; after: string }>(`card:${d.id}`);
        if (data?.type === 'revert_push' && key === 'revert') {
          const p = this.hq.store.getProject(data.project_id);
          if (!p?.repo_path || !p.remote) return;
          void git.revertPushed(p.repo_path, p.remote, p.default_branch, data.before, data.after, sha => rememberPush(this.hq, sha)).then(r => {
            this.hq.bus.emit({ type: r.ok ? 'push.reverted' : 'box.problem', importance: r.ok ? 'notable' : 'alarm', project_id: p.id,
              summary: r.ok ? `Reverted the outside push to ${p.default_branch} on ${p.name}` : `Couldn't revert the outside push on ${p.name}: ${r.error}` });
          });
        }
        return;
      }
      default: return;
    }
  }

  // Sends something into the item's session as the next message (warm when possible).
  private continueWith(item: Item, kind: NextKind, body: string, teammateId?: string): void {
    const running = this.runner.activeFor(item.id).some(r => r.role !== 'reviewer' && r.role !== 'planner');
    this.setNext(item.id, { kind, body, role: 'builder', warm: true, ...(teammateId ? { teammate: teammateId } : {}) });
    this.withdrawCards(item.id, ['merge', 'unverified']);
    if (running) return; // goes in after the current run ends
    if (!item.teammate && !teammateId) { // never had a teammate (answered by the planner): plan again with his words
      this.setNext(item.id, null);
      this.note(item, null, 'owner', body, 'owner');
      this.set(item.id, { state: 'new' });
      void this.plan(item.id);
      return;
    }
    this.set(item.id, { state: 'queued' });
    this.emit(item, 'item.requeued', `#${item.id} goes back to ${teammate(this.hq.settings, teammateId ?? item.teammate)?.name ?? 'the team'}`, 'info');
    this.kick();
  }

  // Retry on an undone item: its branch is already merged as far as git is concerned (the
  // undo doesn't change that), so it starts fresh: a new branch from the current default
  // branch with the change re-applied (see reapplyUndone), a cold session, and a brief that
  // says it was merged and undone, with his reason if he gave one.
  private redoUndone(item: Item, text: string | null): void {
    const { store } = this.hq;
    const project = this.project(item.project_id);
    const undone = store.listEvents({ item_id: item.id, limit: 300 }).find(e => e.type === 'item.undone');
    const revert = typeof undone?.data.revert_sha === 'string' ? undone.data.revert_sha : null;
    const why = store.listNotes({ item_id: item.id, kind: 'owner', limit: 50 }).find(n => n.body.startsWith('Undone: '))?.body.slice(8) ?? null;
    if (item.worktree && git.isRepo(project.repo_path)) void git.removeWorktree(project.repo_path, item.worktree);
    this.set(item.id, { branch: null, worktree: null, session_ref: null });
    const body = [
      `This change was merged into ${project.default_branch}, then Vaan undid it${why ? ` (why, in his words: ${why})` : ' (he didn\'t say why)'}.`,
      `He asked to bring it back${text ? ` (his words: ${text})` : ''}.`,
      `You're on a fresh branch from the current ${project.default_branch}.`,
    ].join(' ');
    this.setNext(item.id, { kind: 'redo', body, role: 'builder', warm: false, redo: { merge_sha: item.merge_sha!, revert_sha: revert } });
  }

  // ================= item actions =================

  itemAction(item_id: number, action: ItemAction, note?: string | null): Item {
    const item = this.item(item_id);
    const text = note?.trim() || null;
    const stopRuns = (): void => {
      for (const r of this.runner.activeFor(item.id)) { this.cancelReasons.set(r.id, 'owner'); this.runner.cancel(r.id); }
      // A pull teammate's claim ends too, so its run isn't shown as running forever.
      for (const r of this.hq.store.listRuns({ item_id: item.id, statuses: ['running', 'starting'], limit: 20 })) {
        if (r.adapter === 'pull') this.hq.store.updateRun(r.id, { status: 'cancelled', ended_at: new Date().toISOString(), error: 'stopped by the owner' });
      }
      const g = this.groups.get(item.id);
      if (g) { g.decided = true; this.groups.delete(item.id); }
    };
    switch (action) {
      case 'merge': case 'merge_anyway':
        // On unverified work, Merge runs the checks first; "merge anyway" is his explicit choice to skip them.
        if (item.state !== 'review' && item.state !== 'unverified') throw new EngineError(409, `#${item.id} isn't ready to merge (it's ${item.state})`);
        if (this.merging.has(item.id)) throw new EngineError(409, `#${item.id} is already being merged`);
        if (text) this.note(item, null, 'owner', text, 'owner');
        void this.doMerge(item.id, 'desk', action === 'merge_anyway').catch(err => this.boxProblem(item, 'merging', err));
        return this.item(item.id);
      case 'changes':
        if (text) this.note(item, null, 'owner', text, 'owner');
        this.continueWith(item, 'owner', text ?? 'Have another critical look at this.');
        return this.item(item.id);
      case 'reply':
        if (!text) throw new EngineError(400, 'write something to send');
        this.note(item, null, 'owner', text, 'owner');
        this.continueWith(item, 'owner', text);
        return this.item(item.id);
      case 'undo': {
        if (!item.merge_sha) throw new EngineError(409, `#${item.id} was never merged`);
        if (item.state === 'undone') throw new EngineError(409, `#${item.id} is already undone`);
        if (this.undoing.has(item.id)) throw new EngineError(409, `#${item.id} is already being undone`);
        if (['planning', 'running', 'checking'].includes(item.state)) throw new EngineError(409, `#${item.id} is ${item.state} again; stop it first, then undo`);
        const project = this.project(item.project_id);
        if (!git.isRepo(project.repo_path)) throw new EngineError(409, `${project.name}'s repo isn't on the box, so the merge can't be undone here`);
        this.undoing.add(item.id);
        void git.revertMerge(project.repo_path, item.merge_sha, project.default_branch, project.remote).then(async r => {
          if (!r.ok) { this.boxProblem(item, 'undoing the merge', r.error); return; }
          const it = this.set(item.id, { state: 'undone' });
          this.withdrawCards(item.id);
          if (text) this.note(it, null, 'owner', `Undone: ${text}`, 'owner');
          this.emit(it, 'item.undone', `Undid #${item.id}: ${item.title}`, 'notable', { revert_sha: r.sha, merge_sha: item.merge_sha });
          if (project.remote) {
            const p = await git.push(project.repo_path!, project.remote, project.default_branch, sha => rememberPush(this.hq, sha));
            if (!p.ok) this.emit(it, 'push.failed', `Undid #${item.id} locally, but pushing failed: ${line(p.stderr, 200)}`, 'notable');
          }
        }).catch(err => this.boxProblem(item, 'undoing the merge', err)).finally(() => this.undoing.delete(item.id));
        return item;
      }
      case 'retry': {
        // A split item is retried through its pieces: the ones that didn't land go again.
        if (this.isSplit(item)) {
          if (text) this.note(item, null, 'owner', text, 'owner');
          const kids = this.hq.store.listItems({ parent_id: item.id, limit: 100 }).filter(k => ['failed', 'stuck', 'unverified'].includes(k.state));
          if (!kids.length) throw new EngineError(409, `none of #${item.id}'s pieces failed or got stuck, so there's nothing to try again; retry a piece itself`);
          this.withdrawCards(item.id);
          const it = this.set(item.id, { state: 'running' });
          for (const k of kids) this.itemAction(k.id, 'retry', text);
          this.emit(it, 'item.requeued', `Trying the pieces of #${item.id} that didn't land again`, 'info', {}, 'owner');
          return this.item(item.id);
        }
        stopRuns();
        if (text) this.note(item, null, 'owner', text, 'owner');
        // He may have just signed the tool in: try now rather than at the next check.
        const lt = teammate(this.hq.settings, this.getNext(item.id)?.teammate ?? item.teammate);
        if (lt && loginHold(this.hq, lt.id)) this.clearLogin(lt, 'owner');
        // A retry on work held by a usage limit is his call to try now: if the limit is still
        // real, the next run meets it again and the hold comes back on its own.
        if (lt && heldUntil(this.hq, lt.id)) {
          const who = limitOwner(lt, lt.id);
          for (const x of this.hq.settings.teammates) if (limitOwner(x, x.id) === who) this.hq.store.setKv(`limit:${x.id}`, '');
          this.hq.bus.emit({ type: 'limit.reset', importance: 'info', actor: 'owner', summary: `Trying ${who} now instead of waiting for its limit to reset`, data: { teammates: [lt.id], early: true } });
        }
        this.set(item.id, { failures: 0 });
        this.hq.store.setKv(`switched:${item.id}`, '');
        this.hq.store.setKv(`stalls:${item.id}`, '0');
        if (!item.plan) { this.set(item.id, { state: 'new' }); void this.plan(item.id); return this.item(item.id); }
        if (item.state === 'undone' && item.merge_sha && this.branchWork(item, this.project(item.project_id))) {
          this.redoUndone(item, text);
        } else if (item.teammate) this.setNext(item.id, { kind: 'retry', body: text ? `He asked for another try (his words): ${text}` : 'He asked for another try.', role: 'builder', warm: true });
        this.withdrawCards(item.id);
        this.set(item.id, { state: 'queued' });
        this.emit(item, 'item.requeued', `Trying #${item.id} again`, 'info', {}, 'owner');
        this.kick();
        return this.item(item.id);
      }
      case 'cancel': {
        stopRuns();
        this.withdrawCards(item.id);
        this.setNext(item.id, null);
        const it = this.set(item.id, { state: 'cancelled' });
        this.emit(it, 'item.cancelled', `Cancelled #${item.id}: ${item.title}`, 'info', {}, 'owner');
        const project = this.hq.store.getProject(item.project_id);
        if (project?.repo_path && item.worktree && git.isRepo(project.repo_path)) void git.removeWorktree(project.repo_path, item.worktree).then(() => this.set(item.id, { worktree: null }));
        for (const k of this.hq.store.listItems({ parent_id: item.id, limit: 100 })) if (!FINAL_STATES.includes(k.state)) this.itemAction(k.id, 'cancel', null);
        this.updateParent(item.parent_id);
        return it;
      }
      case 'stop': {
        stopRuns();
        this.withdrawCards(item.id, ['plan', 'merge', 'unverified', 'stuck']);
        const it = this.set(item.id, { state: 'stuck' });
        this.emit(it, 'item.stopped', `Stopped #${item.id}; it waits for you`, 'info', {}, 'owner');
        return it;
      }
      case 'raise': case 'lower': {
        const it = this.set(item.id, { priority: item.priority + (action === 'raise' ? 1 : -1) });
        this.kick();
        return it;
      }
      default: throw new EngineError(400, `unknown action ${String(action)}`);
    }
  }

  // ================= the box =================

  control(action: ControlAction, via: string): { paused: boolean; quiet: boolean } {
    const { store } = this.hq;
    const say = (type: string, summary: string, importance: Importance = 'notable'): void => { this.hq.bus.emit({ type, summary, importance, actor: via }); };
    switch (action) {
      case 'pause': store.setKv('paused', '1'); say('box.paused', 'Paused: nothing new starts until you resume'); break;
      case 'resume': store.setKv('paused', '0'); say('box.resumed', 'Resumed'); this.clearAllLogins('owner'); this.checkRunners(); this.tick(); break;
      case 'quiet': store.setKv('quiet', '1'); say('box.quiet', 'Quiet mode: only alarms and cards reach you', 'info'); break;
      case 'normal': store.setKv('quiet', '0'); say('box.normal', 'Back to normal updates', 'info'); break;
      case 'restart': say('box.restarting', 'Restarting the box', 'notable'); requestRestart(`restart asked for by ${via}`); break;
      case 'backup': void this.backupNow(via); break;
      case 'weekly_look': void this.lookAtRouting(via, `asked:${new Date().toISOString()}`); break;
      default: throw new EngineError(400, `unknown control ${String(action)}`);
    }
    return { paused: store.getKv('paused') === '1', quiet: store.getKv('quiet') === '1' };
  }

  // ================= routing guidance: the weekly look =================

  // Due once a week: the most recent set weekday at or after the set time. A box that was
  // down then looks as soon as it's back; the week's key keeps it to one look.
  private weeklyLook(): void {
    const cfg = this.hq.settings.weekly_look;
    if (!cfg?.enabled || this.looking) return;
    const day = String(cfg.day || 'monday').toLowerCase();
    const at = clockTime(cfg.time) ?? '09:00';
    const tz = this.hq.settings.timezone;
    let week: string | null = null;
    for (let n = 0; n < 7 && !week; n++) {
      const c = localClock(tz, new Date(Date.now() - n * 86_400_000));
      if (c.weekday === day && (n > 0 || c.hm >= at)) week = c.day;
    }
    if (!week || this.hq.store.getKv('weekly:last') === week) return;
    void this.lookAtRouting('box', week);
  }

  // Reads the record and opens one card with what it would change, or says quietly that
  // there's nothing to judge yet. `week` names the look; one he asks for gets its own.
  lookAtRouting(via: string, week: string): Promise<void> {
    if (this.looking) return this.looking;
    const { store, settings } = this.hq;
    store.setKv('weekly:last', week.startsWith('asked:') ? store.getKv('weekly:last') ?? '' : week);
    const DAYS = 7;
    this.looking = (async () => {
      let record = this.views.record(DAYS);
      let days = DAYS;
      // A quiet week: read a month so the numbers mean something.
      if (workRuns(record) < 5) { record = this.views.record(30); days = 30; }
      const team = settings.teammates.filter(t => t.enabled);
      const runs = workRuns(record);
      if (runs < 3) {
        this.hq.bus.emit({ type: 'routing.quiet', importance: 'info', actor: via, summary: `Weekly look at who does what: only ${runs} run${runs === 1 ? '' : 's'} in the last ${days} days, too few to judge, so no card this week`, data: { runs, days } });
        return;
      }
      let look: RoutingLook | null = null;
      let by = 'the planner';
      let why = '';
      let runId: number | null = null;
      let itemId: number | null = null;
      const t = teammate(settings, settings.planner.teammate);
      const unavailable = !t ? `${settings.planner.teammate} isn't on the team` : !this.plannerRuns(t) ? `${t.name} can't plan here`
        : heldUntil(this.hq, t.id) ? `${t.name} is at its usage limit` : loginHold(this.hq, t.id) ? `${t.name} isn't signed in on the box`
          : this.runnerWaits(t) ? `${t.name} can't start as the runner yet` : '';
      const project = this.lookProject();
      if (t && !unavailable && project) {
        // A record of its own on the board, so the run (and its log) can be opened like any other.
        const item = store.createItem({
          project_id: project.id, title: `Weekly look at who does what (${week.startsWith('asked:') ? 'asked for' : `week of ${week}`})`,
          body: 'Read the team record and propose what to change about who gets which kind of work.', kind: 'ops', source: 'system', state: 'done',
        });
        itemId = item.id;
        try {
          const { done } = this.runner.start({
            item, project, teammate: t, role: 'planner', model: settings.planner.model, effort: settings.planner.effort,
            prompt: routingPrompt({ record, team, guidance: this.routingGuidance(), days }),
            system: loadPrompt('company', this.opts.promptsDir),
            cwd: runAsFor(settings, t) ? null : settings.data_dir, teamTools: false,
          });
          const { run, result } = await done;
          runId = run.id;
          look = parseRouting(result.result_text);
          if (!look) why = isHoldError(result.error) ? `the planner stopped (${line(result.error, 120)})` : `the planner's answer couldn't be read (${result.status})`;
        } catch (err) {
          why = `the planner couldn't start (${err instanceof Error ? err.message : String(err)})`;
        }
      } else why = unavailable || 'there is no project to file it under';
      if (!look) { look = deterministicLook(record, team); by = 'a plain reading of the numbers'; }
      if (itemId) store.updateItem(itemId, { result: look.summary || 'Nothing to change.' });
      this.openRoutingCard(look, record, days, week, by, why, itemId, runId, via);
    })().catch(err => this.boxProblem(null, 'the weekly look at who does what', err)).finally(() => { this.looking = null; });
    return this.looking;
  }

  private lookProject(): Project | null {
    const { store } = this.hq;
    return store.getProject('hq') ?? store.listProjects().find(p => this.isTheBox(p)) ?? store.listProjects()[0] ?? null;
  }

  private openRoutingCard(look: RoutingLook, record: RecordRow[], days: number, week: string, by: string, why: string, itemId: number | null, runId: number | null, via: string): void {
    const { store, settings } = this.hq;
    const name = (id: string): string => teammate(settings, id)?.name ?? id;
    // One card: an older look still waiting is replaced by this one.
    for (const d of store.listDecisions({ status: 'open', limit: 1000 })) {
      if (d.kind === 'other' && this.kv<{ type?: string }>(`card:${d.id}`)?.type === 'routing') {
        store.updateDecision(d.id, { status: 'withdrawn', answered_at: new Date().toISOString() });
        this.hq.bus.emit({ type: 'decision.withdrawn', importance: 'info', summary: `No longer needed: ${d.question} (a newer weekly look replaced it)`, data: { decision_id: d.id } });
      }
    }
    if (!look.changes.length && !look.guidance) {
      this.hq.bus.emit({ type: 'routing.quiet', importance: 'info', actor: via, item_id: itemId, run_id: runId, summary: `Weekly look at who does what: ${look.summary || 'nothing to change'}`, data: { by, days } });
      return;
    }
    const facts = [
      look.summary,
      by !== 'the planner' ? `From ${by}${why ? `, because ${why}` : ''}.` : '',
      ...look.changes.map(c => `- ${c.kind} work to ${name(c.teammate)}${c.model ? ` on ${c.model}` : ''}${c.effort ? ` at ${c.effort}` : ''}: ${c.why}`),
      `The record, last ${days} days:`,
      ...workRows(record).slice(0, 8).map(r => `- ${recordLine(r, name(r.teammate))}`),
    ].filter(Boolean).join('\n');
    this.openCard({
      item: itemId ? store.getItem(itemId) : null, project_id: itemId ? undefined : this.lookProject()?.id ?? null, kind: 'other',
      question: `Change who gets which work? ${look.changes.length} suggestion${look.changes.length === 1 ? '' : 's'} from this week's look`,
      facts,
      options: [
        { key: 'approve', label: 'Use this from now on', effect: 'the planner reads it every time it plans, until a later look replaces it' },
        { key: 'skip', label: 'Skip it', effect: 'nothing changes' },
      ],
      default_key: null, risk: 'reversible', group_key: 'routing', asked_by: settings.planner.teammate,
      data: { type: 'routing', look, week },
    });
  }

  private answerRouting(d: Decision, key: string, note: string | null, look: RoutingLook, week: string): void {
    const { store } = this.hq;
    if (key !== 'approve') {
      this.hq.bus.emit({ type: 'routing.skipped', importance: 'info', actor: 'owner', item_id: d.item_id, summary: "Skipped this week's routing suggestions; nothing changed", data: { decision_id: d.id } });
      return;
    }
    const name = (id: string): string => teammate(this.hq.settings, id)?.name ?? id;
    const text = [
      look.guidance || look.changes.map(c => `- ${c.kind} work: prefer ${name(c.teammate)}${c.model ? ` on ${c.model}` : ''}${c.effort ? ` at ${c.effort}` : ''}. ${c.why}`).join('\n'),
      note ? `His note: ${note}` : '',
    ].filter(Boolean).join('\n');
    const at = new Date().toISOString();
    this.setKv('routing:guidance', { text, approved_at: at, decision_id: d.id, week, changes: look.changes });
    this.note(null, null, 'context', `Routing guidance he approved (${at.slice(0, 10)}), which the planner reads every plan:\n${text}`, 'owner');
    this.hq.bus.emit({ type: 'routing.approved', importance: 'info', actor: 'owner', item_id: d.item_id, summary: `The planner now follows this week's routing guidance (${look.changes.length} change${look.changes.length === 1 ? '' : 's'})`, data: { decision_id: d.id, guidance: text } });
  }

  // What he approved from a weekly look at who does what; the planner reads it every plan.
  private routingGuidance(): string | null {
    const g = this.kv<{ text: string; approved_at: string }>('routing:guidance');
    return g?.text ? `${g.text}\n(Approved ${g.approved_at.slice(0, 10)}.)` : null;
  }

  // ================= backups =================

  private backupDir(): string {
    const dir = this.hq.settings.backup?.dir;
    return dir ? resolve(this.hq.settings.data_dir, dir) : join(this.hq.settings.data_dir, 'backups');
  }

  // Once a day, at the set time in his time zone, or as soon after it as the box is up.
  // A failed one is tried again an hour later; he hears about it once that day.
  private nightlyBackup(): void {
    const cfg = this.hq.settings.backup;
    if (!cfg?.enabled || this.backingUp) return;
    const { store } = this.hq;
    const now = localClock(this.hq.settings.timezone);
    if (now.hm < (clockTime(cfg.time) ?? '03:30') || store.getKv('backup:last_day') === now.day) return;
    const failed = store.getKv('backup:failed_at');
    if (failed && Date.now() - Date.parse(failed) < 3600_000) return;
    void this.backupNow('box', now.day);
  }

  // `day` names a scheduled backup (hq-<day>.db); one he asks for also gets the time, so it never replaces the night's.
  backupNow(via: string, day?: string): Promise<BackupResult | null> {
    if (this.backingUp) return this.backingUp;
    const { store, settings } = this.hq;
    const clock = localClock(settings.timezone);
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const name = day ? `hq-${day}.db` : `hq-${clock.day}-${stamp}.db`;
    const keep = Math.max(1, Math.round(settings.backup?.keep ?? 14));
    const dir = this.backupDir();
    this.backingUp = backupDb(store.db, dir, name, keep).then(r => {
      if (day) store.setKv('backup:last_day', day);
      const recovered = !!store.getKv('backup:failed_at');
      store.setKv('backup:failed_at', '');
      store.setKv('backup:last', JSON.stringify({ name, at: new Date().toISOString(), bytes: r.bytes }));
      this.hq.bus.emit({
        type: 'backup.done', importance: 'info', actor: via,
        summary: `Backed up the box's memory to ${name} (${sizeWords(r.bytes)}, ${r.items} items)${recovered ? ', working again after the last one failed' : ''}; keeping the newest ${keep}`,
        data: { path: r.path, bytes: r.bytes, items: r.items, removed: r.removed, scheduled: !!day },
      });
      return r;
    }, (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log('error', 'backup failed', err);
      store.setKv('backup:failed_at', new Date().toISOString());
      // Scheduled ones alarm once a day; one he asked for always answers him.
      const alarmed = day && store.getKv('backup:alarmed_day') === day;
      if (day) store.setKv('backup:alarmed_day', day);
      this.hq.bus.emit({
        type: 'backup.failed', importance: alarmed ? 'notable' : 'alarm', actor: via,
        summary: `The backup of hq.db didn't work: ${line(msg, 200)}. Nothing else is affected${day ? '; the box tries again in an hour' : ''}.`,
        data: { error: msg, dir, scheduled: !!day },
      });
      return null;
    }).finally(() => { this.backingUp = null; });
    return this.backingUp;
  }

  backups(): { dir: string; time: string; enabled: boolean; keep: number; backups: { name: string; bytes: number; at: string }[]; failed_at: string | null } {
    const cfg = this.hq.settings.backup;
    return {
      dir: this.backupDir(), enabled: !!cfg?.enabled, time: clockTime(cfg?.time) ?? '03:30', keep: cfg?.keep ?? 14,
      backups: listBackups(this.backupDir()), failed_at: this.hq.store.getKv('backup:failed_at') || null,
    };
  }

  // Someone pushed to main outside the box: offer to undo it.
  private offerRevertPush(e: HqEvent): void {
    const p = e.project_id ? this.hq.store.getProject(e.project_id) : null;
    const d = e.data as { before?: string; after?: string; deleted?: boolean; branch?: string };
    if (!p?.repo_path || !p.remote || !d.before || !d.after || d.deleted || /^0+$/.test(d.before)) return;
    this.openCard({
      project_id: p.id, kind: 'other', question: `Revert the outside push to ${p.default_branch} on ${p.name}?`,
      facts: `${e.summary} The box didn't make this change, so nothing checked it.`,
      options: [{ key: 'revert', label: 'Revert it', effect: 'adds a revert commit and pushes it' }, { key: 'keep', label: 'Keep it' }],
      default_key: 'keep', risk: 'reversible', data: { type: 'revert_push', project_id: p.id, before: d.before, after: d.after },
    });
  }

  // ================= views =================

  board(): Board { return this.views.board(); }

  items(f: { project_id?: string; states?: string[]; limit?: number }): ItemSummary[] {
    return this.views.summarize(this.hq.store.listItems({ project_id: f.project_id, states: f.states, limit: f.limit ?? 200 }));
  }

  itemDetail(item_id: number): ItemDetail {
    const { store } = this.hq;
    const item = this.item(item_id);
    const project = this.project(item.project_id);
    const range = this.diffRange(item, project);
    return {
      item: this.views.summarize([item])[0],
      project,
      children: this.views.summarize(store.listItems({ parent_id: item.id, limit: 100 })),
      runs: store.listRuns({ item_id: item.id, limit: 200 }),
      events: store.listEvents({ item_id: item.id, limit: 300 }),
      notes: store.listNotes({ item_id: item.id, limit: 200 }),
      decisions: store.listDecisions({ item_id: item.id, limit: 100 }),
      diffstat: range ? git.diffstat(project.repo_path!, range) : null,
      follow_ups: this.views.summarize(store.listItems({ origin_id: item.id, limit: 100 })),
    };
  }

  private diffRange(item: Item, project: Project): string | null {
    if (!git.isRepo(project.repo_path)) return null;
    if (item.merge_sha) return `${item.merge_sha}^1..${item.merge_sha}`;
    if (item.branch && git.gitSync(project.repo_path, ['rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}`]) !== null) return `${project.default_branch}...${item.branch}`;
    return null;
  }

  diff(item_id: number): string {
    const item = this.item(item_id);
    const project = this.project(item.project_id);
    const range = this.diffRange(item, project);
    return range ? git.patch(project.repo_path!, range) : '';
  }

  team(): TeamView {
    const { settings, store } = this.hq;
    const active = this.runner.activeRuns();
    const queued = store.listItems({ states: ['queued'], limit: 2000 });
    return {
      teammates: settings.teammates.map(t => ({ ...t, active_runs: active.filter(r => r.teammate === t.id).length, queued: queued.filter(i => i.teammate === t.id).length })),
      record: this.views.record(),
      lessons: store.listNotes({ kind: 'lesson', limit: 30 }),
      routing: this.kv<{ text: string; approved_at: string; decision_id: number }>('routing:guidance'),
    };
  }

  since(ts: string): SinceView {
    const when = Number.isNaN(Date.parse(ts)) ? new Date(Date.now() - 86_400_000).toISOString() : new Date(ts).toISOString();
    return this.views.since(when);
  }

  // ================= the team tools =================

  private sourceFor(caller: string): AskOpts['source'] {
    if (caller === 'muse' || caller === 'duet' || caller === 'grokbot') return caller;
    return 'teammate';
  }

  private makeOps(): TeamOps {
    const store = this.hq.store;
    return {
      board: (_caller, project_id) => ({
        projects: store.listProjects(),
        items: this.views.summarize(store.listItems({ project_id, states: ACTIVE_STATES, limit: 300 })),
        needs_you: store.listDecisions({ status: 'open', limit: 1000 }).length,
      }),

      itemContext: (_caller, item_id) => this.itemDetail(item_id),

      fileItem: (caller, p) => {
        this.project(p.project_id);
        if (p.origin_id != null) this.item(p.origin_id); // a link to an item that isn't there is a 404, not a broken row
        const title = line(p.title, 90);
        return this.createAndPlan(title, `${p.title}\n\n${p.body}`.trim(), {
          project_id: p.project_id, source: this.sourceFor(caller), actor: caller,
          outside_text: caller === 'muse' || !!p.outside_text, origin_id: p.origin_id ?? undefined,
        });
      },

      nextWork: caller => store.listItems({ states: ['queued'], limit: 200 }).filter(i => i.teammate === caller),

      claim: (caller, item_id) => {
        const item = this.item(item_id);
        const t = teammate(this.hq.settings, caller);
        const mine = item.teammate === caller || (!item.teammate && t?.adapter === 'pull');
        if (item.state !== 'queued' || !mine) throw new EngineError(409, `#${item_id} isn't waiting for ${caller} (it's ${item.state}${item.teammate ? `, for ${item.teammate}` : ''})`);
        const it = this.set(item_id, { state: 'running', teammate: caller, attempts: item.attempts + 1 });
        const run = store.createRun({
          item_id, project_id: item.project_id, teammate: caller, role: this.branchWork(item, this.project(item.project_id)) ? 'builder' : 'researcher',
          adapter: 'pull', model_requested: item.model ?? t?.default_model ?? 'unknown', effort_requested: item.effort ?? t?.default_effort ?? 'unknown', status: 'running',
        });
        this.emit(it, 'run.started', `${t?.name ?? caller} picked up #${item_id}: ${item.title}`, 'info', { role: run.role, pull: true }, caller, run.id);
        return it;
      },

      handoff: (caller, item_id, h) => {
        let item = this.item(item_id);
        // A teammate the box started may hand off through the tool too; its run finishes normally.
        if (this.runner.stashHandoff(item_id, caller, h)) return item;
        let run = store.listRuns({ item_id, statuses: ['running'], limit: 10 }).find(r => r.adapter === 'pull' && r.teammate === caller);
        if (!run) {
          if (item.state === 'queued' && item.teammate === caller) { this.ops.claim(caller, item_id); item = this.item(item_id); run = store.listRuns({ item_id, limit: 1 })[0]; }
          else throw new EngineError(409, `#${item_id} isn't claimed by ${caller}`);
        }
        const final = store.updateRun(run.id, { status: 'succeeded', ended_at: new Date().toISOString(), handoff: h, result_text: h.did, last_output_at: new Date().toISOString() });
        this.emit(item, 'run.finished', `${teammate(this.hq.settings, caller)?.name ?? caller} handed off #${item_id}: ${line(h.did, 140)}`, 'info', { status: 'succeeded' }, caller, run.id);
        const result: RunResult = { status: 'succeeded', session_id: null, ran_as: null, cost_usd: null, turns: null, denials: [], result_text: h.did, handoff: h, error: null, wheel: null };
        this.sideEffects(item, final, h);
        void this.afterSuccess(item, final, { ...result, handoff: h }).catch(err => this.boxProblem(item, 'finishing a handoff', err));
        return this.item(item_id);
      },

      askOwner: (caller, p) => {
        const item = p.item_id ? this.item(p.item_id) : null;
        if (!item && !p.project_id) throw new EngineError(400, 'say which item or project this is about');
        if (!item && p.project_id) this.project(p.project_id);
        const risk = p.risk ?? 'reversible';
        return this.openCard({
          item, project_id: item?.project_id ?? p.project_id ?? null, kind: 'question', question: p.question, facts: p.facts ?? '',
          options: p.options, default_key: p.default_key ?? null, risk, asked_by: caller,
          timeout_ms: risk === 'reversible' && p.default_key ? questionTimeoutMs(this.hq.settings) : null,
        });
      },

      addNote: (caller, p) => {
        this.project(p.project_id);
        const item = p.item_id ? this.item(p.item_id) : null;
        const n = this.note(item, p.project_id, p.kind ?? 'context', p.body, caller);
        this.hq.bus.emit({ type: 'note.added', importance: 'info', actor: caller, project_id: n.project_id ?? p.project_id, item_id: item?.id ?? null, summary: `${caller} left a ${p.kind ?? 'context'} note: ${line(p.body, 120)}` });
        return n;
      },

      updateProjectNotes: (caller, p) => {
        const project = this.project(p.project_id);
        const notes = String(p.notes ?? '').replace(/\r\n/g, '\n').trim();
        if (notes.length > PROJECT_NOTES_MAX) throw new EngineError(400, `notes are ${notes.length} characters; keep them under ${PROJECT_NOTES_MAX} (short and true: what the next teammate needs first)`);
        if (notes === project.notes.trim()) return project;
        const updated = store.upsertProject({ id: project.id, name: project.name, notes });
        const d = notesDiff(project.notes, notes);
        const name = teammate(this.hq.settings, caller)?.name ?? caller;
        this.hq.bus.emit({
          type: 'project.notes_updated', importance: 'info', actor: caller, project_id: project.id,
          summary: `${name} updated ${project.name}'s notes (${d.words})${p.why ? `: ${line(p.why, 140)}` : ''}`,
          data: { why: p.why, added: d.added, removed: d.removed, before: project.notes, after: notes },
        });
        return updated;
      },

      wake: (caller, p) => {
        let item = this.item(p.item_id);
        if (p.teammate) {
          const t = teammate(this.hq.settings, p.teammate);
          if (!t || !t.enabled) throw new EngineError(400, `${p.teammate} isn't an enabled teammate`);
          if (t.id !== item.teammate) {
            item = this.set(item.id, { teammate: t.id, model: t.models.includes(item.model ?? '') ? item.model : t.default_model, effort: atLeast(item.effort, t.default_effort) });
          }
        }
        const busy = this.runner.activeFor(item.id).some(r => r.role !== 'reviewer');
        if (!busy && ['stuck', 'failed', 'unverified'].includes(item.state)) {
          // A real fresh chance, the same as his Retry: the count starts again and old cards go.
          item = this.set(item.id, { failures: 0 });
          store.setKv(`switched:${item.id}`, '');
          store.setKv(`stalls:${item.id}`, '0');
          this.withdrawCards(item.id);
          if (item.plan && item.teammate && !this.getNext(item.id)) {
            this.setNext(item.id, { kind: 'retry', body: `${caller} woke this item: ${p.reason}`, role: 'builder', warm: true });
          }
        }
        if (!busy && ['queued', 'stuck', 'failed', 'unverified'].includes(item.state)) {
          if (!item.plan) { this.set(item.id, { state: 'new' }); void this.plan(item.id); }
          else item = this.set(item.id, { state: 'queued' });
        }
        this.emit(item, 'item.woken', `${caller} woke #${item.id}${p.teammate ? ` for ${p.teammate}` : ''}: ${line(p.reason, 140)}`, 'info', {}, caller);
        this.kick();
        return this.item(item.id);
      },
    };
  }
}

// Project notes are what the next teammate reads first, so they stay short.
const PROJECT_NOTES_MAX = 4000;

// A line-level summary of a notes change: which lines came and went.
export function notesDiff(before: string, after: string): { added: string[]; removed: string[]; words: string } {
  const lines = (t: string): string[] => t.split('\n').map(l => l.trim()).filter(Boolean);
  const a = lines(before);
  const b = lines(after);
  const added = b.filter(l => !a.includes(l));
  const removed = a.filter(l => !b.includes(l));
  const first = added[0] ? `; "${line(added[0], 80)}"` : '';
  const words = added.length || removed.length ? `+${added.length} −${removed.length} line${added.length + removed.length === 1 ? '' : 's'}${first}` : 'reworded';
  return { added, removed, words };
}

// "No change needed" in a handoff, in a few common phrasings.
const NO_CHANGE = /\bno (code )?changes? (is |was |were )?(needed|required|necessary)\b|\bnothing (needed|to change)\b|\balready (done|works|working|fixed|in place|correct|handled)\b/i;

function stripBlocks(text: string): string {
  return text.replace(/```(handoff|plan|verdict)[\s\S]*?```/g, '').trim();
}

function questionTimeoutMs(settings: Settings): number {
  const m = Number(settings.question_timeout_minutes ?? 30);
  return (Number.isFinite(m) && m > 0 ? m : 30) * 60_000;
}

// Two Claude Code teammates on the same login share one usage limit.
function sameAccount(a: TeammateConfig, b: TeammateConfig): boolean {
  if (a.adapter !== 'claude' || b.adapter !== 'claude') return false;
  return (a.bin ?? 'claude') === (b.bin ?? 'claude') && (a.env?.CLAUDE_CONFIG_DIR ?? '') === (b.env?.CLAUDE_CONFIG_DIR ?? '');
}

// The last few non-empty lines of some output, for a card.
function lastLines(text: string, n: number): string {
  return text.split('\n').map(l => l.trimEnd()).filter(Boolean).slice(-n).map(l => line(l, 200)).join('\n');
}
