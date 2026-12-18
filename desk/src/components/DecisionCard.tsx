// One decision card: the question, one line of facts, the risk, and the answers
// with the default marked. The owner's attention is the scarce thing, so the
// question is always the biggest text and the default is always one tap.
import { useCallback, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { Decision } from '../api/types';
import { useLive } from '../live/store';
import { fullTime, until, when } from '../lib/format';
import { useNow } from '../lib/useNow';
import { focusNeighbourRow } from '../lib/rows';
import { useUi } from '../lib/ui';
import { RiskTag } from './bits';

// Answer a card: it leaves the board at once, comes back if the box says no.
export function useAnswer() {
  const { setBoard, refreshBoard } = useLive();
  const { toast } = useUi();
  return useCallback(async (d: Decision, key: string, note?: string) => {
    const label = d.options.find(o => o.key === key)?.label ?? key;
    setBoard(b => ({ ...b, needs_you: b.needs_you.filter(x => x.id !== d.id) }));
    try {
      await api.answer(d.id, key, note);
      toast(`${label} — ${shorten(d.question, 60)}`, 'good');
      return true;
    } catch (err) {
      toast(errorText(err), 'bad');
      return false;
    } finally {
      refreshBoard();
    }
  }, [setBoard, refreshBoard, toast]);
}

// A short beat for the leaving animation; none when motion is reduced.
function settle(): Promise<void> {
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  return reduced ? Promise.resolve() : new Promise(r => setTimeout(r, 170));
}

export function shorten(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

export function DecisionCard({ d, big = false, projectName, showItemLink = true, row = false }: {
  d: Decision; big?: boolean; projectName?: string; showItemLink?: boolean;
  row?: boolean;  // a focusable row (Home): y answers with the default, 1–3 pick, enter opens
}) {
  const answer = useAnswer();
  const navigate = useNavigate();
  const now = useNow(10_000);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);  // the answer on its way

  const act = async (key: string) => {
    setBusy(key);
    await settle();  // the card eases out first, so the answer is felt, not just gone
    const ok = await answer(d, key, note.trim() || undefined);
    if (!ok) setBusy(null);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!row || busy || e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'y' && d.default_key) { e.preventDefault(); focusNeighbourRow(e.currentTarget); act(d.default_key); return; }
    if (/^[1-9]$/.test(e.key)) {
      const o = d.options[Number(e.key) - 1];
      if (o) { e.preventDefault(); focusNeighbourRow(e.currentTarget); act(o.key); }
      return;
    }
    if ((e.key === 'Enter' || e.key === 'o') && d.item_id) { e.preventDefault(); navigate(`/items/${d.item_id}`); }
  };

  const def = d.options.find(o => o.key === d.default_key);
  const timer = d.timeout_at && d.risk === 'reversible' && def ? until(d.timeout_at, now) : '';

  return (
    <article
      className={`decision${big ? ' decision-big' : ''} risk-edge-${d.risk}${busy ? ' decision-leaving' : ''}`}
      aria-label={d.question}
      tabIndex={row ? 0 : undefined}
      data-row={row ? '' : undefined}
      onKeyDown={row ? onKeyDown : undefined}
    >
      <div className="decision-meta">
        <RiskTag risk={d.risk} />
        {projectName && <span className="muted">{projectName}</span>}
        <span className="muted">{kindLabel(d.kind)}</span>
        {d.asked_by && d.asked_by !== 'box' && <span className="muted">asked by {d.asked_by}</span>}
        <time className="muted push" dateTime={d.created_at} title={fullTime(d.created_at)}>{when(d.created_at, now)}</time>
      </div>
      <h3 className="decision-q">{d.question}</h3>
      {d.facts && <p className="decision-facts">{d.facts}</p>}
      <div className="decision-options" role="group" aria-label="Answers">
        {d.options.map((o, i) => {
          const isDef = o.key === d.default_key;
          return (
            <button
              key={o.key}
              className={`btn ${isDef ? 'btn-primary' : ''}`}
              disabled={!!busy}
              aria-busy={busy === o.key || undefined}
              onClick={() => act(o.key)}
              title={o.effect || undefined}
            >
              {big ? <span className="opt-num" aria-hidden>{i + 1}</span> : row && <span className="opt-num opt-num-row" aria-hidden>{i + 1}</span>}
              {o.label}
              {isDef && <span className="default-mark" aria-label="default">default</span>}
            </button>
          );
        })}
        <button className="btn btn-quiet btn-small" onClick={() => setNoteOpen(o => !o)} aria-expanded={noteOpen}>
          {noteOpen ? 'No note' : '+ note'}
        </button>
      </div>
      {big && d.options.some(o => o.effect) && (
        <ul className="effects">
          {d.options.filter(o => o.effect).map(o => <li key={o.key}><b>{o.label}:</b> {o.effect}</li>)}
        </ul>
      )}
      {noteOpen && (
        <textarea
          className="note-input"
          placeholder="Anything to add with your answer (goes to whoever asked)"
          value={note}
          onChange={e => setNote(e.target.value)}
          rows={2}
          autoFocus
        />
      )}
      <div className="decision-foot">
        {timer
          ? <span className="muted">Goes ahead with <b>{def!.label}</b> in {timer} if you don't answer</span>
          : d.risk !== 'reversible' ? <span className="muted">Waits for you. Never acts on its own.</span> : <span />}
        {showItemLink && d.item_id && <Link className="btn-link" to={`/items/${d.item_id}`}>Open item #{d.item_id} →</Link>}
      </div>
    </article>
  );
}

export function kindLabel(k: Decision['kind']): string {
  switch (k) {
    case 'plan': return 'plan';
    case 'merge': return 'merge';
    case 'question': return 'question';
    case 'unverified': return 'unverified result';
    case 'restart': return 'restart';
    case 'stuck': return 'stuck';
    default: return 'decision';
  }
}
