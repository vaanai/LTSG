// The deck: decisions one at a time, big. y = default, 1–3 = that answer,
// n = not now, j/k = move, x = select, shift-y = approve the selection with
// defaults. On the phone: swipe right for the default, left for not now.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { Decision } from '../api/types';
import { ErrorLine, Kbd, Loading, RiskTag } from '../components/bits';
import { Logo } from '../components/Logo';
import { DecisionCard, mainOptions, shorten, useAnswer } from '../components/DecisionCard';
import { useLive } from '../live/store';
import { hasModifier, isTyping } from '../lib/keys';
import { plural } from '../lib/format';
import { useUi } from '../lib/ui';

export function Deck() {
  const { board, boardError, refreshBoard, setBoard, projects } = useLive();
  const { toast, modalOpen } = useUi();
  const answer = useAnswer();
  const navigate = useNavigate();
  const [deferred, setDeferred] = useState<number[]>([]);
  const [currentId, setCurrentId] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirm, setConfirm] = useState<Decision[] | null>(null);

  const order = useMemo(() => {
    const ds = board?.needs_you ?? [];
    const later = ds.filter(d => deferred.includes(d.id)).sort((a, b) => deferred.indexOf(a.id) - deferred.indexOf(b.id));
    return [...ds.filter(d => !deferred.includes(d.id)), ...later];
  }, [board?.needs_you, deferred]);

  // Keep a current card even as cards come and go.
  const lastIndex = useRef(0);
  let index = order.findIndex(d => d.id === currentId);
  if (index === -1) index = Math.min(lastIndex.current, Math.max(0, order.length - 1));
  lastIndex.current = index;
  const current = order[index] ?? null;

  useEffect(() => {
    if (current && current.id !== currentId) setCurrentId(current.id);
  }, [current, currentId]);

  // Drop selections whose cards are gone.
  useEffect(() => {
    if (!board) return;
    const open = new Set(board.needs_you.map(d => d.id));
    setSelected(s => {
      const next = new Set([...s].filter(id => open.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [board]);

  const move = useCallback((delta: number) => {
    if (!order.length) return;
    const i = (index + delta + order.length) % order.length;
    setCurrentId(order[i].id);
  }, [order, index]);

  const notNow = useCallback(() => {
    if (!current) return;
    const nextCard = order[index + 1] ?? order[0];
    setDeferred(d => [...d.filter(x => x !== current.id), current.id]);
    if (nextCard && nextCard.id !== current.id) setCurrentId(nextCard.id);
  }, [current, order, index]);

  const pick = useCallback((key: string | null | undefined) => {
    if (!current || !key) return;
    const nextCard = order[index + 1] ?? null;
    if (nextCard) setCurrentId(nextCard.id);
    answer(current, key);
  }, [current, order, index, answer]);

  const toggleSelect = useCallback((id: number) => {
    setSelected(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }, []);

  const sendBatch = useCallback(async (ds: Decision[], confirmRisky: boolean) => {
    const ids = ds.map(d => d.id);
    setBoard(b => ({ ...b, needs_you: b.needs_you.filter(d => !ids.includes(d.id) || (!confirmRisky && d.risk !== 'reversible')) }));
    setConfirm(null);
    try {
      const r = await api.batch(ids, confirmRisky);
      setSelected(new Set());
      const skipped = r.skipped.length ? ` · skipped ${r.skipped.length}: ${r.skipped.map(s => `#${s.id} ${s.reason}`).join('; ')}` : '';
      toast(`Approved ${plural(r.answered.length, 'card')} with defaults${skipped}`, r.skipped.length ? 'info' : 'good');
    } catch (err) {
      toast(errorText(err), 'bad');
    } finally {
      refreshBoard();
    }
  }, [refreshBoard, setBoard, toast]);

  const batch = useCallback(() => {
    const ds = order.filter(d => selected.has(d.id));
    if (!ds.length) { toast('Select cards with x first', 'info'); return; }
    const noDefault = ds.filter(d => !d.default_key);
    if (noDefault.length) toast(`${plural(noDefault.length, 'card')} without a default will be skipped`, 'info');
    const risky = ds.filter(d => d.risk !== 'reversible' && d.default_key);
    if (risky.length) setConfirm(ds);
    else sendBatch(ds, false);
  }, [order, selected, sendBatch, toast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || hasModifier(e) || modalOpen || e.defaultPrevented) return;
      if (confirm) {
        if (e.key === 'Escape') setConfirm(null);
        return;
      }
      const k = e.key;
      if (k === 'Y') { e.preventDefault(); batch(); return; }
      if (k === 'y') { e.preventDefault(); pick(current?.default_key); return; }
      if (/^[1-9]$/.test(k) && current) {
        const o = mainOptions(current)[Number(k) - 1];
        if (o) { e.preventDefault(); pick(o.key); }
        return;
      }
      if (k === 'n') { e.preventDefault(); notNow(); return; }
      if (k === 'j' || k === 'ArrowDown' || k === 'ArrowRight') { e.preventDefault(); move(1); return; }
      if (k === 'k' || k === 'ArrowUp' || k === 'ArrowLeft') { e.preventDefault(); move(-1); return; }
      if (k === 'x' && current) { e.preventDefault(); toggleSelect(current.id); return; }
      if (k === 'Enter' && (e.target as HTMLElement | null)?.closest?.('button, a')) return;
      if ((k === 'o' || k === 'Enter') && current?.item_id) { e.preventDefault(); navigate(`/items/${current.item_id}`); return; }
      if (k === 'Escape') setSelected(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [batch, pick, notNow, move, toggleSelect, current, confirm, modalOpen, navigate]);

  if (!board) return boardError ? <ErrorLine error={boardError} retry={refreshBoard} /> : <Loading what="Reading the deck" />;
  const projectName = (id: string | null) => projects.find(p => p.id === id)?.name ?? id ?? undefined;

  if (!order.length) {
    return (
      <div className="deck deck-empty calm">
        <Logo size={56} title="" />
        <p className="calm-line">Nothing to decide right now.</p>
        <p className="calm-sub">The team brings you the next one when it matters.</p>
        <p><Link className="btn" to="/">Back to Home</Link></p>
      </div>
    );
  }

  const selectedList = order.filter(d => selected.has(d.id));
  const riskyCount = selectedList.filter(d => d.risk !== 'reversible').length;

  return (
    <div className="deck">
      <div className="deck-head">
        <h1>Decisions <span className="count">{order.length}</span></h1>
        <span className="muted small">{index + 1} of {order.length}{deferred.includes(current?.id ?? -1) ? ' · put off once' : ''}</span>
        <span className="push hide-narrow muted small"><Kbd>y</Kbd> default <Kbd>1–3</Kbd> pick <Kbd>n</Kbd> not now <Kbd>j</Kbd>/<Kbd>k</Kbd> move <Kbd>x</Kbd> select <Kbd>⇧Y</Kbd> approve selection</span>
      </div>

      <div className="deck-grid">
        <div className="deck-stage">
          {current && (
            <SwipeCard
              key={current.id}
              onRight={() => pick(current.default_key)}
              onLeft={notNow}
              onTap={() => current.item_id && navigate(`/items/${current.item_id}`)}
              canRight={!!current.default_key}
            >
              {selected.has(current.id) && <div className="selected-flag">Selected</div>}
              <DecisionCard d={current} big projectName={projectName(current.project_id)} />
            </SwipeCard>
          )}
          <div className="deck-nav">
            <button className="btn" onClick={() => move(-1)} aria-label="Previous card">← Prev</button>
            <button className="btn" onClick={notNow}>Not now</button>
            {current && <button className={`btn ${selected.has(current.id) ? 'btn-on' : ''}`} onClick={() => toggleSelect(current.id)} aria-pressed={selected.has(current.id)}>{selected.has(current.id) ? 'Selected' : 'Select'}</button>}
            <button className="btn" onClick={() => move(1)} aria-label="Next card">Next →</button>
          </div>
          <p className="muted small swipe-hint">Swipe right for the default, left for not now, tap to open the item.</p>
        </div>

        <aside className="deck-queue" aria-label="All open decisions">
          {selectedList.length > 0 && (
            <div className="batch-bar">
              <span>{selectedList.length} selected{riskyCount ? ` · ${riskyCount} not reversible` : ''}</span>
              <button className="btn btn-primary btn-small" onClick={batch}>Approve with defaults</button>
              <button className="btn btn-small btn-quiet" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          )}
          <ol>
            {order.map((d, i) => (
              <li key={d.id} className={d.id === current?.id ? 'current' : ''}>
                <input
                  type="checkbox"
                  checked={selected.has(d.id)}
                  onChange={() => toggleSelect(d.id)}
                  aria-label={`Select: ${d.question}`}
                />
                <button className="queue-q" onClick={() => setCurrentId(d.id)}>
                  <span className="muted">{i + 1}.</span> {shorten(d.question, 70)}
                </button>
                <RiskTag risk={d.risk} />
              </li>
            ))}
          </ol>
        </aside>
      </div>

      {confirm && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label="Confirm risky answers">
          <div className="panel confirm">
            <h2>These aren't reversible</h2>
            <p>Approving the selection answers each card with its default, including:</p>
            <ul className="risky-list">
              {confirm.filter(d => d.risk !== 'reversible' && d.default_key).map(d => (
                <li key={d.id}>
                  <RiskTag risk={d.risk} /> <b>{d.question}</b>
                  <span className="muted"> → {d.options.find(o => o.key === d.default_key)?.label}</span>
                </li>
              ))}
            </ul>
            <div className="row">
              <button className="btn" onClick={() => sendBatch(confirm, false)} autoFocus>Only the reversible ones</button>
              <button className="btn btn-danger push" onClick={() => sendBatch(confirm, true)}>Approve all {confirm.length}</button>
            </div>
            <button className="btn btn-quiet btn-small" onClick={() => setConfirm(null)}>Cancel (esc)</button>
          </div>
        </div>
      )}
    </div>
  );
}

// Horizontal swipe on touch/pen; ignores drags that start on buttons or fields.
function SwipeCard({ children, onRight, onLeft, onTap, canRight }: {
  children: ReactNode; onRight: () => void; onLeft: () => void; onTap: () => void; canRight: boolean;
}) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const THRESHOLD = 90;

  return (
    <div
      className="swipe"
      style={{ transform: dx ? `translateX(${dx}px) rotate(${dx / 40}deg)` : undefined }}
      data-dir={dx > THRESHOLD ? 'right' : dx < -THRESHOLD ? 'left' : undefined}
      onPointerDown={e => {
        if (e.pointerType === 'mouse') return;
        if ((e.target as HTMLElement).closest('button, a, input, textarea, select')) return;
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
      }}
      onPointerMove={e => {
        if (!start.current || start.current.id !== e.pointerId) return;
        const x = e.clientX - start.current.x;
        const y = e.clientY - start.current.y;
        if (Math.abs(y) > Math.abs(x) * 1.2 && Math.abs(x) < 20) return; // vertical scroll
        setDx(x);
      }}
      onPointerUp={e => {
        if (!start.current) return;
        const moved = e.clientX - start.current.x;
        start.current = null;
        setDx(0);
        if (moved > THRESHOLD && canRight) onRight();
        else if (moved < -THRESHOLD) onLeft();
        else if (Math.abs(moved) < 8) onTap();
      }}
      onPointerCancel={() => { start.current = null; setDx(0); }}
    >
      <div className="swipe-label swipe-right" aria-hidden>Default ✓</div>
      <div className="swipe-label swipe-left" aria-hidden>Not now</div>
      {children}
    </div>
  );
}
