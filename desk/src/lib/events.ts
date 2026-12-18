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
  if (e.importance === 'needs_owner') return '/deck';
  if (e.project_id) return `/projects/${e.project_id}`;
  return undefined;
}
