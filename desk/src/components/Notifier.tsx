// Toasts for what happens while the desk is open: notable news, new decisions,
// alarms. Short, plain, clickable to the item. Alarms stay until dismissed.
// Progress and other info never toast. A burst (a reconnect replay, a batch
// merge) folds into one line that opens "Since you left", so nothing spams.
import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import type { HqEvent } from '../api/types';
import { eventHref, eventLine, isNotable } from '../lib/events';
import { useEvents, useLive } from '../live/store';
import { useUi, type ToastTone } from '../lib/ui';
import { plural } from '../lib/format';

const BURST_WINDOW_MS = 4_000;
const BURST_MAX = 3;            // toasts per window before folding the rest
const STALE_MS = 15 * 60_000;   // replayed news older than this is "Since you left" material

const GOOD = new Set(['item.merged', 'item.answered', 'backup.done']);
const BAD = new Set(['item.merge_checks_failed', 'item.merge_failed', 'item.merge_conflict', 'push.failed']);

export function Notifier() {
  const { toast } = useUi();
  const { board } = useLive();
  const loc = useLocation();
  const shown = useRef<number[]>([]);
  const folded = useRef(0);
  const foldedAt = useRef(0);
  const path = useRef(loc.pathname);
  path.current = loc.pathname;

  useEvents(ev => {
    if (!isNotable(ev)) return;
    const alarm = ev.importance === 'alarm';
    // The owner did it himself; the desk already said so.
    if (!alarm && ev.actor === 'owner') return;
    // He's looking right at it.
    if (!alarm && ev.item_id && path.current === `/items/${ev.item_id}`) return;
    if (!alarm && ev.importance === 'needs_owner' && path.current === '/deck') return;

    const now = Date.now();
    const age = now - Date.parse(ev.ts);
    shown.current = shown.current.filter(t => now - t < BURST_WINDOW_MS);
    const crowded = shown.current.length >= BURST_MAX;
    if (!alarm && (crowded || (Number.isFinite(age) && age > STALE_MS))) {
      if (now - foldedAt.current > BURST_WINDOW_MS * 3) folded.current = 0;
      folded.current++;
      foldedAt.current = now;
      toast(`${plural(folded.current, 'more update')} came in`, 'info', undefined, { href: '/since', key: 'burst', ms: 8000 });
      return;
    }
    shown.current.push(now);
    const { text, tone } = describe(ev);
    toast(text, tone, undefined, { href: eventHref(ev), key: `ev-${ev.id}` });
  });

  // Tab title carries the number of open decisions: "(3) LTSG".
  const needs = board?.needs_you.length ?? 0;
  useEffect(() => {
    document.title = needs > 0 ? `(${needs}) LTSG` : 'LTSG';
  }, [needs]);
  useEffect(() => () => { document.title = 'LTSG'; }, []);

  return null;
}

function describe(ev: HqEvent): { text: string; tone: ToastTone } {
  const text = eventLine(ev);
  if (ev.importance === 'alarm') return { text, tone: 'alarm' };
  if (ev.importance === 'needs_owner') return { text: /needs you/i.test(text) ? text : `Needs you: ${text}`, tone: 'needs' };
  return { text, tone: GOOD.has(ev.type) ? 'good' : BAD.has(ev.type) ? 'bad' : 'info' };
}
