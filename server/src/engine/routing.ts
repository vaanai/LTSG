// The weekly look at who does what. Once a week the planner reads the team's
// record and proposes what it would change about who gets which kind of work,
// at which model and effort, with the numbers. He approves or skips it; an
// approved proposal becomes routing guidance the planner reads every plan.
// When no planner can run, a plain reading of the numbers stands in for it.
import type { RecordRow } from './contract.ts';
import type { TeammateConfig } from '../config.ts';
import { line, parseJsonBlock } from './util.ts';

export interface RoutingChange { kind: string; teammate: string; model?: string; effort?: string; why: string }
export interface RoutingLook { summary: string; changes: RoutingChange[]; guidance: string }

const WORK = (r: RecordRow): boolean => r.kind !== 'planner' && r.kind !== 'reviewer';
const CODE = new Set(['change', 'hunt']);

// What "landed" means for a kind: merged and kept for code, finished for the rest.
export function landed(r: RecordRow): number {
  return CODE.has(r.kind) ? Math.max(0, r.merged - r.undone) : r.succeeded;
}

export function recordLine(r: RecordRow, name = r.teammate): string {
  return `${name} on ${r.model}, ${r.kind}: ${landed(r)} of ${r.runs} landed`
    + `${CODE.has(r.kind) ? ` (${r.merged} merged, ${r.undone} undone)` : ''}`
    + `${r.failed ? `, ${r.failed} failed` : ''}${r.unverified ? `, ${r.unverified} unverified` : ''}`
    + `${r.avg_minutes !== null ? `, ~${r.avg_minutes} min` : ''}${r.avg_cost_usd !== null ? `, ~$${r.avg_cost_usd}` : ''}`;
}

export function workRuns(record: RecordRow[]): number {
  return record.filter(WORK).reduce((n, r) => n + r.runs, 0);
}

export function workRows(record: RecordRow[]): RecordRow[] { return record.filter(WORK); }

export function routingPrompt(p: { record: RecordRow[]; team: TeammateConfig[]; guidance: string | null; days: number }): string {
  const name = (id: string): string => p.team.find(t => t.id === id)?.name ?? id;
  const rows = p.record.filter(WORK).map(r => `- ${recordLine(r, name(r.teammate))}${r.review_skipped ? `; skipped review ${r.review_skipped}x (${r.review_skipped_undone} later undone)` : ''}`);
  return [
    '# Weekly look at who does what',
    "Once a week you read how the team's work went and tell him what you'd change about who gets which kind of work, at which model and effort. He approves or skips it. Nothing changes without his answer; what he approves you'll read every time you plan.",
    `## The team\n${p.team.map(t => `- ${t.id} (${t.name}): ${t.good_at}. Models, strongest first: ${t.models.join(', ')}. Default ${t.default_model} at ${t.default_effort}.`).join('\n')}`,
    `## The record, last ${p.days} days\n${rows.join('\n') || '- nothing yet'}`,
    p.guidance ? `## The guidance he approved last time\n${p.guidance}` : '',
    'Judge from the numbers, and say when there are too few to judge. Propose only what the record supports; an empty list is a fine answer. Every "why" carries the numbers it rests on. Never propose a weaker model or lower effort to save money unless the record shows the work landing just as well there.',
    'End with a fenced block tagged `routing`: {"summary": "one or two sentences he reads", "changes": [{"kind": "change|research|question|hunt|ops", "teammate": "id", "model": "...", "effort": "...", "why": "with the numbers"}], "guidance": "the few lines the planner should read every plan, or empty"}',
  ].filter(Boolean).join('\n\n');
}

export function parseRouting(text: string | null | undefined): RoutingLook | null {
  const raw = parseJsonBlock(text, 'routing', 'summary');
  if (!raw) return null;
  const changes = (Array.isArray(raw.changes) ? raw.changes : []).filter(x => x && typeof x === 'object').map(x => {
    const c = x as Record<string, unknown>;
    return {
      kind: line(String(c.kind ?? 'change'), 20), teammate: line(String(c.teammate ?? ''), 40),
      model: typeof c.model === 'string' ? line(c.model, 40) : undefined, effort: typeof c.effort === 'string' ? line(c.effort, 12) : undefined,
      why: line(String(c.why ?? ''), 400),
    };
  }).filter(c => c.teammate).slice(0, 8);
  return { summary: line(String(raw.summary ?? ''), 600), changes, guidance: typeof raw.guidance === 'string' ? raw.guidance.trim().slice(0, 2000) : '' };
}

// The plain reading when no planner can run: for each kind of work, if someone with
// enough runs lands clearly more of it than whoever gets most of it now, say so.
export function deterministicLook(record: RecordRow[], team: TeammateConfig[], minRuns = 3): RoutingLook {
  const name = (id: string): string => team.find(t => t.id === id)?.name ?? id;
  const rate = (r: RecordRow): number => landed(r) / Math.max(1, r.runs);
  const changes: RoutingChange[] = [];
  const kinds = [...new Set(record.filter(WORK).map(r => r.kind))];
  for (const kind of kinds) {
    const rows = record.filter(r => WORK(r) && r.kind === kind);
    const main = [...rows].sort((a, b) => b.runs - a.runs)[0];
    const best = rows.filter(r => r.runs >= minRuns)
      .sort((a, b) => rate(b) - rate(a) || (a.avg_minutes ?? Infinity) - (b.avg_minutes ?? Infinity))[0];
    if (!main || !best || best === main || main.runs < minRuns) continue;
    if (rate(best) - rate(main) < 0.2) continue;
    const t = team.find(x => x.id === best.teammate);
    changes.push({
      kind, teammate: best.teammate, model: best.model, effort: t?.default_effort,
      why: `${name(best.teammate)} on ${best.model} landed ${landed(best)} of ${best.runs} ${kind} runs; ${name(main.teammate)} on ${main.model}, which gets most of it, landed ${landed(main)} of ${main.runs}.`,
    });
  }
  const guidance = changes.map(c => `- ${c.kind} work: prefer ${name(c.teammate)} on ${c.model}${c.effort ? ` at ${c.effort}` : ''}. ${c.why}`).join('\n');
  return {
    summary: changes.length
      ? `A plain reading of the numbers (no planner could run): ${changes.length} kind${changes.length === 1 ? '' : 's'} of work landed clearly better with someone else.`
      : 'A plain reading of the numbers (no planner could run): nothing stands out enough to change.',
    changes, guidance,
  };
}
