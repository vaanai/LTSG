// Read-only views for the desk, Grok Bot and the team tools: item summaries,
// the board, the record and the four numbers. Outcomes here are information
// for the team and the planner, never gates.
import type { Hq } from './hq.ts';
import { ownerPresent } from './hq.ts';
import type { Item, Run, Decision, HqEvent } from '../types.ts';
import type { ItemSummary, Board, RecordRow, SinceView } from './contract.ts';
import { teammate, startOfDay, daysAgo, median, line } from './util.ts';
import { heldUntil, limitWords, repoMissing, codeKind, loginHold, loginWords, runnerHold, runnerWords } from './holds.ts';
import { isHoldError } from '../adapters/limits.ts';

// What the engine knows that the store doesn't: runs in flight and their latest lines.
export interface Live {
  activeRuns(): Run[];
  latestLine(itemId: number): string | null;
}

const ACTIVE_STATES = ['new', 'planning', 'waiting_owner', 'queued', 'running', 'checking', 'review', 'stuck', 'unverified'];
export const FINAL_STATES = ['done', 'failed', 'cancelled', 'undone'];
const WORK_ROLES = ['builder', 'researcher', 'retry'];

export class Views {
  private hq: Hq;
  private live: Live;
  constructor(hq: Hq, live: Live) { this.hq = hq; this.live = live; }

  summarize(items: Item[]): ItemSummary[] {
    const { store, settings } = this.hq;
    const open = new Map<number, Decision>();
    for (const d of store.listDecisions({ status: 'open', limit: 1000 })) if (d.item_id && !open.has(d.item_id)) open.set(d.item_id, d);
    const projects = new Map(store.listProjects().map(p => [p.id, p]));
    const active = new Map<number, Run[]>();
    for (const r of this.live.activeRuns()) active.set(r.item_id, [...(active.get(r.item_id) ?? []), r]);
    const paused = store.getKv('paused') === '1';
    const missing = new Map<string, boolean>();
    const repoGone = (id: string): boolean => {
      if (!missing.has(id)) missing.set(id, repoMissing(projects.get(id)));
      return missing.get(id)!;
    };

    return items.map(item => {
      const t = teammate(settings, item.teammate);
      const runs = active.get(item.id) ?? [];
      const work = runs.find(r => r.role !== 'reviewer' && r.role !== 'planner') ?? runs[0];
      const last = store.listRuns({ item_id: item.id, limit: 1 })[0];
      const decision = open.get(item.id) ?? null;
      const project = projects.get(item.project_id);
      return {
        ...item,
        project_name: project?.name ?? item.project_id,
        teammate_name: t?.name ?? item.teammate,
        waiting_on: this.waitingOn(item, decision, runs, paused, !!project?.paused, item.state === 'queued' && codeKind(item.kind) && repoGone(item.project_id) ? project?.repo_path ?? null : null),
        latest_line: this.live.latestLine(item.id) ?? store.listEvents({ item_id: item.id, limit: 1 })[0]?.summary ?? '',
        running_for_s: work ? Math.round((Date.now() - Date.parse(work.started_at)) / 1000) : null,
        ran_as_warning: !!last?.ran_as?.warnings?.length,
        open_decision_id: decision?.id ?? null,
      };
    });
  }

  private waitingOn(item: Item, decision: Decision | null, runs: Run[], paused: boolean, projectPaused: boolean, missingRepo: string | null): string {
    if (decision) return 'you';
    const { settings } = this.hq;
    const t = teammate(settings, item.teammate);
    const held = (id: string | null | undefined): string | null => {
      const until = heldUntil(this.hq, id);
      if (until && id) return limitWords(this.hq, id, until);
      if (id && runnerHold(this.hq, id)) return runnerWords(this.hq, id);
      return id && loginHold(this.hq, id) ? loginWords(this.hq, id) : null;
    };
    switch (item.state) {
      case 'new': case 'planning':
        if (item.state === 'new' && paused) return 'the box (paused)';
        return (item.state === 'new' ? held(settings.planner.teammate) : null) ?? 'the planner';
      case 'waiting_owner': return 'you';
      case 'queued': {
        if (paused) return 'the box (paused)';
        if (projectPaused) return 'the project (paused)';
        if (missingRepo) return `the project's repo (not found at ${missingRepo})`;
        if (!t) return 'a teammate';
        if (t.adapter === 'pull') return `${t.name} to pick it up`;
        if (!t.enabled) return `${t.name} (switched off)`;
        return held(t.id) ?? 'a free slot';
      }
      case 'running': {
        const r = runs.find(x => x.role !== 'reviewer');
        return r ? (teammate(this.hq.settings, r.teammate)?.name ?? r.teammate) : (t?.name ?? 'a teammate');
      }
      case 'checking': {
        if (runs.some(r => r.role === 'reviewer')) return 'checks and a reviewer';
        const r = held(settings.reviewer.teammate);
        return r ? `a reviewer (${r})` : 'checks';
      }
      case 'review': {
        if (runs.some(r => r.role === 'reviewer')) return 'a reviewer';
        const p = this.hq.store.getProject(item.project_id);
        return p?.merge === 'auto' && !item.outside_text && !item.risks.some(r => r !== 'reversible') ? 'the merge queue' : 'you (merge when ready)';
      }
      case 'unverified': return 'you';
      case 'stuck': return runs.length ? 'the box (trying again)' : 'you (retry or cancel)';
      case 'failed': return 'you (it gave up)';
      default: return 'nothing';
    }
  }

  board(): Board {
    const { store, settings } = this.hq;
    const today = startOfDay(settings.timezone);
    const live = store.listItems({ states: ACTIVE_STATES, limit: 1000 });
    const recentBad = store.listItems({ states: ['failed'], since: daysAgo(7), limit: 200 });
    const doneToday = store.listItems({ states: ['done', 'undone', 'cancelled'], since: today, limit: 200 });
    const s = this.summarize([...live, ...recentBad, ...doneToday]);
    const by = (states: string[]): ItemSummary[] => s.filter(i => states.includes(i.state));
    const runsToday = store.listRuns({ since: today, limit: 5000 });
    const runsWeek = store.listRuns({ since: daysAgo(7), limit: 20000 });
    const cost = (rs: Run[]): number => Math.round(rs.reduce((n, r) => n + (r.cost_usd ?? 0), 0) * 100) / 100;
    return {
      needs_you: store.listDecisions({ status: 'open', limit: 200 }),
      moving: by(['new', 'planning', 'running', 'checking']),
      waiting: by(['queued', 'review', 'waiting_owner']),
      stuck: by(['stuck', 'failed', 'unverified']),
      done_today: by(['done', 'undone', 'cancelled']),
      paused: store.getKv('paused') === '1',
      quiet: store.getKv('quiet') === '1',
      owner_present: ownerPresent(this.hq),
      meters: { runs_today: runsToday.length, active_runs: this.live.activeRuns().length, cost_today_usd: cost(runsToday), cost_week_usd: cost(runsWeek) },
      numbers: this.numbers(),
    };
  }

  // The four numbers, over the last 7 days.
  numbers(): Board['numbers'] {
    const { store } = this.hq;
    const since = daysAgo(7);
    const created = store.listItems({ since, limit: 5000 }).filter(i => i.created_at >= since);
    const pickups: number[] = [];
    for (const i of created) {
      const first = store.listRuns({ item_id: i.id, limit: 200 }).filter(r => WORK_ROLES.includes(r.role)).pop();
      if (first) pickups.push((Date.parse(first.started_at) - Date.parse(i.created_at)) / 60_000);
    }
    const merged = store.listEvents({ since, limit: 5000 }).filter(e => e.type === 'item.merged');
    const undone = store.listEvents({ since, limit: 5000 }).filter(e => e.type === 'item.undone');
    const retries = merged.map(e => Math.max(0, store.listRuns({ item_id: e.item_id!, limit: 200 }).filter(r => (r.role === 'builder' || r.role === 'retry') && !isHoldError(r.error)).length - 1));
    const decided = store.listDecisions({ limit: 5000 }).filter(d => d.answered_at && d.answered_at >= since && d.answered_via !== 'timer');
    const round = (n: number | null): number | null => (n === null ? null : Math.round(n * 10) / 10);
    return {
      pickup_minutes_median: round(median(pickups)),
      retries_per_change: retries.length ? round(retries.reduce((a, b) => a + b, 0) / retries.length) : null,
      undo_rate: merged.length ? Math.round((undone.length / merged.length) * 100) / 100 : null,
      owner_decisions_7d: decided.length,
    };
  }

  // Who's good at what: teammate × model × kind of work, from what actually happened.
  record(days = 30): RecordRow[] {
    const { store } = this.hq;
    const runs = store.listRuns({ since: daysAgo(days), limit: 20000 });
    const items = new Map<number, Item>();
    const itemOf = (id: number): Item | null => {
      if (!items.has(id)) { const i = store.getItem(id); if (i) items.set(id, i); }
      return items.get(id) ?? null;
    };
    // The run whose work an item's outcome belongs to: its last successful work run.
    const credited = new Map<number, number>();
    for (const r of [...runs].reverse()) if (WORK_ROLES.includes(r.role) && r.status === 'succeeded') credited.set(r.item_id, r.id);

    const rows = new Map<string, RecordRow & { _cost: number[]; _min: number[] }>();
    for (const r of runs) {
      if (isHoldError(r.error)) continue; // stopped by a usage limit or a missing sign-in: not a result of anyone's work
      const item = itemOf(r.item_id);
      const kind = r.role === 'planner' || r.role === 'reviewer' ? r.role : item?.kind ?? 'change';
      const key = `${r.teammate}|${r.model_requested}|${kind}`;
      let row = rows.get(key);
      if (!row) {
        row = { teammate: r.teammate, model: r.model_requested, kind, runs: 0, succeeded: 0, failed: 0, unverified: 0, merged: 0, undone: 0,
          review_asked: 0, review_skipped: 0, review_skipped_undone: 0, avg_cost_usd: null, avg_minutes: null, _cost: [], _min: [] };
        rows.set(key, row);
      }
      row.runs++;
      if (r.status === 'succeeded') row.succeeded++;
      else if (r.status === 'failed' || r.status === 'timeout') row.failed++;
      else if (r.status === 'unverified') row.unverified++;
      if (r.cost_usd !== null && r.cost_usd !== undefined) row._cost.push(r.cost_usd);
      if (r.ended_at) row._min.push((Date.parse(r.ended_at) - Date.parse(r.started_at)) / 60_000);
      if (credited.get(r.item_id) === r.id && item) {
        if (item.merge_sha) row.merged++;
        if (item.state === 'undone') row.undone++;
        if (r.handoff) {
          if (r.handoff.review_wanted) row.review_asked++;
          else {
            row.review_skipped++;
            if (item.state === 'undone') row.review_skipped_undone++;
          }
        }
      }
    }
    const avg = (xs: number[], d: number): number | null => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * d) / d : null);
    return [...rows.values()].map(({ _cost, _min, ...row }) => ({ ...row, avg_cost_usd: avg(_cost, 100), avg_minutes: avg(_min, 10) }))
      .sort((a, b) => b.runs - a.runs);
  }

  // A few plain lines the planner reads: how recent work went.
  outcomesDigest(): string[] {
    return this.record(14).filter(r => r.kind !== 'planner').slice(0, 12).map(r =>
      `- ${r.teammate} on ${r.model}, ${r.kind}: ${r.runs} runs, ${r.merged} merged, ${r.undone} undone, ${r.failed} failed, ${r.unverified} unverified`
      + `${r.avg_minutes !== null ? `, ~${r.avg_minutes} min` : ''}${r.avg_cost_usd !== null ? `, ~$${r.avg_cost_usd}` : ''}`
      + `${r.review_skipped ? `; skipped review ${r.review_skipped}× (${r.review_skipped_undone} later undone)` : ''}`);
  }

  since(ts: string): SinceView {
    const { store } = this.hq;
    const events = store.listEvents({ since: ts, limit: 5000 });
    const of = (type: string): HqEvent[] => events.filter(e => e.type === type);
    const titles = (evs: HqEvent[]): string => evs.slice(0, 5).map(e => line(e.summary.replace(/^[^:]+:\s*/, ''), 70)).join('; ') + (evs.length > 5 ? `; and ${evs.length - 5} more` : '');
    const lines: string[] = [];
    const add = (evs: HqEvent[], one: string, many: string): void => {
      if (evs.length) lines.push(`${evs.length} ${evs.length === 1 ? one : many}: ${titles(evs)}`);
    };
    add(of('item.merged'), 'change merged', 'changes merged');
    add(of('item.answered'), 'answer ready', 'answers ready');
    add(of('item.failed'), 'item gave up', 'items gave up');
    add(of('item.undone'), 'change undone', 'changes undone');
    const needs = store.listDecisions({ status: 'open', limit: 200 });
    if (needs.length) lines.push(`${needs.length} ${needs.length === 1 ? 'needs' : 'need'} you: ${needs.slice(0, 5).map(d => line(d.question, 70)).join('; ')}`);
    const alarms = events.filter(e => e.importance === 'alarm');
    for (const a of alarms.slice(0, 5)) lines.push(`Alarm: ${a.summary}`);
    if (!lines.length) lines.push('Nothing new since then.');
    const doneIds = new Set([...of('item.merged'), ...of('item.answered')].map(e => e.item_id).filter((x): x is number => !!x));
    const done = this.summarize([...doneIds].map(id => store.getItem(id)).filter((i): i is Item => !!i));
    return { since: ts, lines, done, needs_you: needs, alarms };
  }
}
