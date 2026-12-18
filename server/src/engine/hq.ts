// The shared context every part of the box gets: settings, secrets, the store
// and the event bus. Every event is saved first, then handed to listeners
// (the desk's live stream, Grok Bot, the engine's own reactions).
import type { Settings, Secrets } from '../config.ts';
import type { Store } from '../store/db.ts';
import type { HqEvent, Importance } from '../types.ts';

export type Listener = (e: HqEvent) => void | Promise<void>;

export class Bus {
  private listeners = new Set<Listener>();
  private store: Store;
  constructor(store: Store) { this.store = store; }
  on(fn: Listener): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(e: {
    type: string; summary: string; actor?: string; importance?: Importance;
    project_id?: string | null; item_id?: number | null; run_id?: number | null; data?: Record<string, unknown>;
  }): HqEvent {
    const ev = this.store.addEvent({
      type: e.type, summary: e.summary, actor: e.actor ?? 'box', importance: e.importance ?? 'info',
      project_id: e.project_id ?? null, item_id: e.item_id ?? null, run_id: e.run_id ?? null, data: e.data ?? {},
    });
    for (const fn of this.listeners) {
      try {
        const r = fn(ev);
        if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(err => log('warn', 'listener failed', err));
      } catch (err) { log('warn', 'listener failed', err); }
    }
    return ev;
  }
}

export interface Hq {
  settings: Settings;
  secrets: Secrets;
  store: Store;
  bus: Bus;
}

export function log(level: 'info' | 'warn' | 'error', msg: string, extra?: unknown): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}`;
  if (extra !== undefined) {
    const detail = extra instanceof Error ? extra.stack ?? extra.message : typeof extra === 'string' ? extra : JSON.stringify(extra);
    console[level === 'info' ? 'log' : level](line, detail);
  } else console[level === 'info' ? 'log' : level](line);
}

// Owner presence: the desk pings while open. While he's at the desk, Grok Bot stays quiet except for alarms.
export function ownerPresent(hq: Hq): boolean {
  const seen = hq.store.getKv('owner_seen_at');
  if (!seen) return false;
  return Date.now() - Date.parse(seen) < hq.settings.owner_present_minutes * 60_000;
}
