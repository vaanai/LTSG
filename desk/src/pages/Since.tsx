// "Since you left", in full: the same plain lines Grok Bot would send, then
// alarms, what needs you, and everything that finished (with Undo on merges).
// Defaults to the owner's last visit; a day or a week back is one tap.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { ItemSummary, SinceView } from '../api/types';
import { Empty, ErrorLine, Loading, Section } from '../components/bits';
import { DecisionCard, shorten } from '../components/DecisionCard';
import { useEvents, useLive } from '../live/store';
import { useDebounced } from '../lib/debounce';
import { eventHref, eventLine } from '../lib/events';
import { clock, dur, plural, when } from '../lib/format';
import { useNow } from '../lib/useNow';
import { useUi } from '../lib/ui';

const WINDOWS = [
  { key: '', label: 'Since my last visit' },
  { key: 'day', label: 'Last 24 hours' },
  { key: 'week', label: 'Last 7 days' },
] as const;

function windowTs(key: string): string | undefined {
  if (key === 'day') return new Date(Date.now() - 24 * 3600_000).toISOString();
  if (key === 'week') return new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  return undefined;
}

export function Since() {
  const [params, setParams] = useSearchParams();
  const win = params.get('window') ?? '';
  const [view, setView] = useState<SinceView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { projects } = useLive();
  const now = useNow();
  const projectName = (id: string | null) => projects.find(p => p.id === id)?.name ?? id ?? undefined;

  const load = useCallback(async () => {
    try { setView(await api.since(windowTs(win))); setError(null); } catch (err) { setError(errorText(err)); }
  }, [win]);
  useEffect(() => { setView(null); load(); }, [load]);
  const reload = useDebounced(load, 1500);
  useEvents(ev => { if (ev.importance !== 'info') reload(); });

  const pick = (key: string) => {
    const p = new URLSearchParams(params);
    if (key) p.set('window', key); else p.delete('window');
    setParams(p, { replace: true });
  };

  return (
    <div className="since-page">
      <div className="row">
        <h1>Since you left</h1>
        {view && <span className="muted">{dur((now - Date.parse(view.since)) / 1000)} · since {when(view.since, now)}</span>}
      </div>
      <div className="seg since-window" role="group" aria-label="How far back">
        {WINDOWS.map(w => (
          <button key={w.key} className={win === w.key ? 'on' : ''} aria-pressed={win === w.key} onClick={() => pick(w.key)}>{w.label}</button>
        ))}
      </div>

      {error && !view ? <ErrorLine error={error} retry={load} /> : !view ? <Loading what="Catching up" /> : (
        <>
          {error && <ErrorLine error={`May be out of date: ${error}`} retry={load} />}
          <section className="since since-full" aria-label="Summary">
            {view.lines.length === 0 ? <p className="muted">Nothing new. The team kept quiet.</p> : (
              <ul>{view.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
            )}
          </section>

          {view.alarms.length > 0 && (
            <Section title="Alarms" count={view.alarms.length} className="section-alarm">
              <ul className="alarm-list">
                {view.alarms.map(a => (
                  <li key={a.id}>
                    {eventHref(a) ? <Link to={eventHref(a)!}>{eventLine(a)}</Link> : eventLine(a)}
                    <span className="muted small"> · {clock(a.ts)}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Needs you" count={view.needs_you.length} className="section-needs"
            right={view.needs_you.length > 1 && <Link className="btn btn-small" to="/deck">Open deck</Link>}>
            {view.needs_you.length === 0 ? <Empty>Nothing needs you.</Empty> : (
              <div className="decisions">
                {view.needs_you.map(d => <DecisionCard key={d.id} d={d} projectName={projectName(d.project_id)} />)}
              </div>
            )}
          </Section>

          <DoneList items={view.done} onChanged={load} now={now} />
        </>
      )}
    </div>
  );
}

function DoneList({ items, onChanged, now }: { items: ItemSummary[]; onChanged: () => void; now: number }) {
  const { toast, confirm } = useUi();
  const { refreshBoard } = useLive();
  const counts = useMemo(() => ({
    merged: items.filter(i => i.state === 'done' && i.merge_sha).length,
    answered: items.filter(i => i.state === 'done' && !i.merge_sha).length,
    undone: items.filter(i => i.state === 'undone').length,
  }), [items]);

  const undo = async (i: ItemSummary) => {
    const ok = await confirm({ title: `Undo #${i.id}?`, body: `“${shorten(i.title, 80)}”. The box opens and merges a revert, then tells you.`, ok: 'Undo it' });
    if (!ok) return;
    try {
      await api.itemAction(i.id, 'undo');
      toast(`Undoing #${i.id}: a revert is on its way`, 'good', undefined, { href: `/items/${i.id}` });
      onChanged();
      refreshBoard();
    } catch (err) { toast(errorText(err), 'bad'); }
  };

  return (
    <Section title="Finished" count={items.length}
      right={items.length > 0 && <span className="muted small">{plural(counts.merged, 'merge')} · {counts.answered} answered or done · {counts.undone} undone</span>}>
      {items.length === 0 ? <Empty>Nothing finished in this window.</Empty> : (
        <ul className="done-list">
          {items.map(i => (
            <li key={i.id} className="done-row">
              <div className="row">
                <Link to={`/items/${i.id}`}><span className="muted">#{i.id}</span> {i.title}</Link>
                <span className="muted small">{i.project_name}{i.state === 'undone' ? ' · undone' : i.merge_sha ? ' · merged' : ''} · {when(i.updated_at, now)}</span>
                {i.state === 'done' && i.merge_sha && <button className="btn btn-small btn-quiet push" onClick={() => undo(i)}>Undo</button>}
              </div>
              {i.result && <p className="small muted">{shorten(i.result, 220)}</p>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
