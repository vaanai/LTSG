// What kind of event is this, for the desk's purposes.
import type { HqEvent } from '../api/types';

// A run's progress line. The real box sends run.progress with the line as the
// summary; older shapes carried data.line.
export function isProgress(e: HqEvent): boolean {
  return e.type.endsWith('.progress') || e.type === 'run.line' || typeof e.data?.line === 'string';
}

export function progressLine(e: HqEvent): string {
  return typeof e.data?.line === 'string' ? e.data.line : e.summary;
}

// Worth a toast while the desk is open.
export function isNotable(e: HqEvent): boolean {
  return e.importance === 'notable' || e.importance === 'needs_owner' || e.importance === 'alarm';
}

// Where a click on this event should go.
export function eventHref(e: HqEvent): string | undefined {
  if (e.item_id) return `/items/${e.item_id}`;
  if (e.type.startsWith('backup.')) return '/settings';
  if (e.type.startsWith('routing.')) return '/team';
  if (e.importance === 'needs_owner') return '/deck';
  if (e.project_id) return `/projects/${e.project_id}`;
  return undefined;
}

// ---- flags an item carries between events (the board's summary doesn't say) ----

// "Edits its own checks": the change touches files the checks lean on.
// "Checks held": its checks wait for the runner user, a calm wait like a limit.
export interface ItemFlags { checksEdited?: CheckEditList; checksHeld?: boolean }
type CheckEditList = { path: string; why: string }[];

// What clears a checks hold: the checks ran, or the item moved on.
const MOVED_ON = new Set([
  'item.checking', 'checks.passed', 'checks.failed', 'run.started', 'item.ready', 'item.merged', 'item.done',
  'item.failed', 'item.stuck', 'item.cancelled', 'item.unverified', 'item.undone', 'item.stopped', 'item.requeued',
]);

export function isChecksHeld(e: HqEvent): boolean {
  return e.type === 'item.waiting' && !!e.data?.checks_held;
}

export function checkEditFiles(e: HqEvent): CheckEditList {
  const files = e.data?.files;
  if (!Array.isArray(files)) return [];
  return files
    .map(f => (typeof f === 'string' ? { path: f, why: '' } : f && typeof f === 'object' ? { path: String((f as { path?: unknown }).path ?? ''), why: String((f as { why?: unknown }).why ?? '') } : null))
    .filter((f): f is { path: string; why: string } => !!f && !!f.path);
}

// Fold one event into the flags (events in the order they happened).
export function foldFlags(flags: Record<number, ItemFlags>, e: HqEvent): Record<number, ItemFlags> {
  const id = e.item_id;
  if (!id || isProgress(e)) return flags;
  const cur = flags[id];
  if (e.type === 'item.checks_edited') {
    const files = checkEditFiles(e);
    return { ...flags, [id]: { ...cur, checksEdited: files.length ? files : [{ path: '', why: '' }] } };
  }
  if (isChecksHeld(e)) return { ...flags, [id]: { ...cur, checksHeld: true } };
  if (cur?.checksHeld && MOVED_ON.has(e.type)) return { ...flags, [id]: { ...cur, checksHeld: false } };
  return flags;
}

// Text-only fallback when no event was seen: the box's own words for a held check.
export function heldByLine(line: string | null | undefined): boolean {
  return !!line && /checks wait until the box can run them/i.test(line);
}

// A small mark for a timeline line, so the kinds read at a glance.
export function eventMark(e: HqEvent): string {
  switch (e.type) {
    case 'backup.done': return '⛁';
    case 'backup.failed': return '!';
    case 'item.merge_checks_failed': return '✗';
    case 'item.checks_edited': return '△';
    case 'item.moved': return '→';
    case 'item.merged': return '✓';
    case 'checks.passed': return '✓';
    case 'item.waiting': return isChecksHeld(e) ? '⏸' : '';
    default:
      if (e.type.startsWith('routing.')) return '↻';
      return '';
  }
}

// One plain line for an event, in a toast or a list. The box's summary is the
// line; a few types get a word of context the summary leaves out.
export function eventLine(e: HqEvent): string {
  const s = e.summary || e.type;
  if (e.type === 'item.moved' && typeof e.data?.from === 'string' && typeof e.data?.to === 'string' && !/→|moved/i.test(s)) {
    return `${s} (${e.data.from} → ${e.data.to})`;
  }
  if (e.type === 'backup.failed' && typeof e.data?.error === 'string' && !s.includes(e.data.error)) {
    return `${s}: ${e.data.error}`;
  }
  return s;
}
