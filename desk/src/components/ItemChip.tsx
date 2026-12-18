// One item as a row in a lane: state colour, who and what model, age, what it
// waits on, the latest line. Rows are focusable (j/k on Home); `space` or the
// ▸ button peeks: the last handoff line, live progress and a reply box that
// steers whoever has it, without leaving Home.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { Handoff, HqEvent, ItemDetail, ItemSummary, Run } from '../api/types';
import { heldByLine, isProgress, progressLine } from '../lib/events';
import { ago, clock, dur, isLimitWait, isLoginWait, stateTone, when } from '../lib/format';
import { useEvents, useLive } from '../live/store';
import { useUi } from '../lib/ui';
import { StatePill, WhoTag } from './bits';
import { shorten } from './DecisionCard';

export function ItemChip({ item, now, showProject = false }: { item: ItemSummary; now: number; showProject?: boolean }) {
  const [peek, setPeek] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { flags } = useLive();
  const f = flags[item.id];
  const held = item.state === 'checking' && (f?.checksHeld ?? heldByLine(item.latest_line));
  const stuck = item.state === 'stuck';
  const age = item.running_for_s != null ? dur(item.running_for_s) : ago(item.created_at, now);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); setPeek(p => !p); return; }
    if (e.key === 'Enter' || e.key === 'o') { e.preventDefault(); navigate(`/items/${item.id}`); return; }
    if (e.key === 'Escape' && peek) { e.preventDefault(); e.stopPropagation(); setPeek(false); }
  };

  const closePeek = useCallback(() => { setPeek(false); rootRef.current?.focus(); }, []);

  return (
    <div
      ref={rootRef}
      className={`chip tone-edge-${stateTone(item.state)}${stuck ? ' chip-stuck' : ''}${peek ? ' chip-peeking' : ''}`}
      tabIndex={0}
      data-row
      aria-label={`#${item.id} ${item.title}`}
      onKeyDown={onKeyDown}
    >
      <div className="chip-main">
        <Link to={`/items/${item.id}`} className="chip-title" tabIndex={-1}>
          <span className="muted">#{item.id}</span> {item.title}
        </Link>
        <div className="chip-meta">
          <StatePill state={item.state} />
          {showProject && <span className="muted">{item.project_name}</span>}
          <WhoTag who={item.teammate_name ?? item.teammate} model={item.model} effort={item.effort} warn={item.ran_as_warning} />
          {held ? <ChecksHeld /> : item.waiting_on && <Waiting on={item.waiting_on} />}
          {f?.checksEdited && <EditsChecksTag />}
          <span className="muted push">{age}</span>
        </div>
        {item.latest_line && !peek && <p className="chip-line" title={item.latest_line}>{item.latest_line}</p>}
      </div>
      <button
        className="icon-btn"
        onClick={() => setPeek(p => !p)}
        aria-expanded={peek}
        aria-label={peek ? `Close peek on #${item.id}` : `Peek at #${item.id}`}
        title="Peek and reply (space)"
      >{peek ? '▾' : '▸'}</button>
      {peek && <Peek item={item} now={now} onClose={closePeek} />}
    </div>
  );
}

// "waits on Claude limit (resets 3:40 PM)" reads as a calm pause, not trouble.
export function Waiting({ on }: { on: string }) {
  if (isLimitWait(on)) {
    return <span className="waiting waiting-limit" title="A usage limit is resting. Nothing failed; it picks up by itself when the limit resets.">⏸ waits on <b>{on}</b></span>;
  }
  if (isLoginWait(on)) {
    return <span className="waiting waiting-limit" title="The tool isn't signed in on the box. Nothing failed; it picks up once it's signed in (the box checks every 15 minutes, or press Resume).">⏸ waits: <b>{on}</b></span>;
  }
  return <span className="waiting">waits on <b>{on}</b></span>;
}

// Its checks wait for the box to run them as the runner user: work done, nothing failed.
export function ChecksHeld() {
  return <span className="waiting waiting-limit" title="The teammate's work is done. The box can't start the checks as the runner user yet; they run by themselves once it can.">⏸ checks wait for the runner</span>;
}

// The change edits files its own checks lean on, so a pass partly checks itself.
export function EditsChecksTag() {
  return <span className="tag tag-quiet-warn" title="This change edits the tests or config its checks run. A pass partly checks itself, so look at what changed in them.">edits its own checks</span>;
}

function latestHandoff(runs: Run[]): { run: Run; h: Handoff } | null {
  const r = [...runs].sort((a, b) => b.id - a.id).find(x => x.handoff);
  return r?.handoff ? { run: r, h: r.handoff } : null;
}

function Peek({ item, now, onClose }: { item: ItemSummary; now: number; onClose: () => void }) {
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<HqEvent[]>([]);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const { toast } = useUi();
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    try { setDetail(await api.item(item.id)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [item.id]);
  useEffect(() => { load(); return () => window.clearTimeout(timer.current); }, [load]);

  useEvents(ev => {
    if (ev.item_id !== item.id) return;
    if (isProgress(ev)) { setLive(l => [ev, ...l.filter(x => x.id !== ev.id)].slice(0, 5)); return; }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(load, 400); // a handoff or state change: read it again
  });

  const send = async () => {
    const note = reply.trim();
    if (!note) return;
    setSending(true);
    try {
      await api.itemAction(item.id, 'reply', note);
      setReply('');
      toast(running(item) ? `Steer sent to #${item.id}` : `Sent to #${item.id}`, 'good');
    } catch (err) {
      toast(errorText(err), 'bad');
    } finally {
      setSending(false);
    }
  };

  const ho = detail ? latestHandoff(detail.runs) : null;
  const stored = (detail?.events ?? []).filter(isProgress);
  const seen = new Set<number>();
  const lines = [...live, ...stored]
    .filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true)))
    .sort((a, b) => b.id - a.id)
    .slice(0, 3);

  return (
    <div className="chip-peek" aria-label={`Peek at #${item.id}`}>
      {error && !detail && <p className="error-line small">{error} <button className="btn-link" onClick={load}>Try again</button></p>}
      <div className="peek-block">
        <span className="peek-label">Last handoff</span>
        {!detail && !error ? <span className="muted small">Reading…</span> : ho ? (
          <div className="small">
            <p className="peek-did">{shorten(ho.h.did || '—', 220)}</p>
            {ho.h.unsure && <p className="peek-unsure">Unsure: {shorten(ho.h.unsure, 160)}</p>}
            {ho.h.next && <p className="muted">Next: {shorten(ho.h.next, 140)}</p>}
            <p className="muted">{ho.run.teammate} · run #{ho.run.id}{ho.run.ended_at ? ` · ${when(ho.run.ended_at, now)}` : ''}</p>
          </div>
        ) : <span className="muted small">None yet.</span>}
      </div>
      <div className="peek-block">
        <span className="peek-label">Latest{running(item) && <span className="live-tag"> live</span>}</span>
        {lines.length > 0 ? (
          <ol className="progress-lines small">
            {lines.map(e => <li key={e.id}><span className="muted mono">{clock(e.ts)}</span> {progressLine(e)}</li>)}
          </ol>
        ) : <p className="chip-line full">{item.latest_line || <span className="muted">No progress line yet.</span>}</p>}
      </div>
      <form className="row peek-reply" onSubmit={e => { e.preventDefault(); send(); }}>
        <input
          value={reply}
          onChange={e => setReply(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}
          placeholder={running(item) ? 'Steer it (goes to whoever is working on it)' : 'Reply (goes to whoever has it)'}
          aria-label={`Reply to #${item.id}`}
        />
        <button className="btn btn-small" disabled={sending || !reply.trim()} aria-busy={sending || undefined}>Send</button>
        <Link className="btn btn-small btn-quiet" to={`/items/${item.id}`}>Open</Link>
      </form>
    </div>
  );
}

function running(i: ItemSummary): boolean {
  return ['running', 'checking', 'planning'].includes(i.state);
}
