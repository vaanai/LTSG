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
  const { toast, confirm } = useUi();
  return useCallback(async (d: Decision, key: string, note?: string, confirmed = false) => {
    if (key === 'merge_anyway' && !confirmed && !(await confirmMergeAnyway(confirm, d))) return false;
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
  }, [setBoard, refreshBoard, toast, confirm]);
}

// Merging work whose checks failed is his deliberate call: one more look first.
type ConfirmFn = ReturnType<typeof useUi>['confirm'];
function confirmMergeAnyway(confirm: ConfirmFn, d: Decision): Promise<boolean> {
  return confirm({
    title: d.item_id ? `Merge #${d.item_id} without passing checks?` : 'Merge without passing checks?',
    body: 'It goes into the main branch as it is, failing checks and all. Undo stays one tap away on the item.',
    ok: 'Merge anyway', danger: true,
  });
}

// The answers shown as the card's main buttons (project moves sit in their own row).
export function mainOptions(d: Decision) {
  return d.options.filter(o => !o.key.startsWith('project:'));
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

  const { confirm } = useUi();
  const act = async (key: string) => {
    // Merging work whose checks failed is his deliberate call: one more look first.
    if (key === 'merge_anyway' && !(await confirmMergeAnyway(confirm, d))) return;
    setBusy(key);
    await settle();  // the card eases out first, so the answer is felt, not just gone
    const ok = await answer(d, key, note.trim() || undefined, true);
    if (!ok) setBusy(null);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!row || busy || e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'y' && d.default_key) { e.preventDefault(); focusNeighbourRow(e.currentTarget); act(d.default_key); return; }
    if (/^[1-9]$/.test(e.key)) {
      const o = mainOptions(d)[Number(e.key) - 1];
      if (o) { e.preventDefault(); focusNeighbourRow(e.currentTarget); act(o.key); }
      return;
    }
    if ((e.key === 'Enter' || e.key === 'o') && d.item_id) { e.preventDefault(); navigate(`/items/${d.item_id}`); }
  };

  const def = d.options.find(o => o.key === d.default_key);
  const where = planWhere(d);
  const main = mainOptions(d);
  const moveOptions = d.options.filter(o => o.key.startsWith('project:'));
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
      {where && (
        <p className="decision-where">
          <span className="muted">In</span> <b>{where.project}</b>
          {where.pick === 'guessed' && <span className="tag tag-amber" title="You didn't name a project and no planner could pick, so the box went with the most recently active one">guessed</span>}
          {where.pick === 'planner' && <span className="muted small">the planner picked it{where.why ? ` (${where.why})` : ''}</span>}
        </p>
      )}
      <h3 className="decision-q">{where ? where.rest : d.question}</h3>
      <Facts d={d} skipWhere={!!where} />
      <div className="decision-options" role="group" aria-label="Answers">
        {main.map((o, i) => {
          const isDef = o.key === d.default_key;
          const deliberate = o.key === 'merge_anyway';
          return (
            <button
              key={o.key}
              className={`btn ${isDef ? 'btn-primary' : ''}${deliberate ? ' btn-deliberate' : ''}`}
              disabled={!!busy}
              aria-busy={busy === o.key || undefined}
              onClick={() => act(o.key)}
              title={o.effect || undefined}
            >
              {big ? <span className="opt-num" aria-hidden>{i + 1}</span> : row && <span className="opt-num opt-num-row" aria-hidden>{i + 1}</span>}
              {o.label}{deliberate && '…'}
              {isDef && <span className="default-mark" aria-label="default">default</span>}
            </button>
          );
        })}
        <button className="btn btn-quiet btn-small" onClick={() => setNoteOpen(o => !o)} aria-expanded={noteOpen}>
          {noteOpen ? 'No note' : '+ note'}
        </button>
      </div>
      {moveOptions.length > 0 && (
        <div className="decision-move" role="group" aria-label="Put it in another project">
          <span className="muted small">Put it in…</span>
          {moveOptions.map(o => (
            <button key={o.key} className="btn btn-small btn-quiet" disabled={!!busy} aria-busy={busy === o.key || undefined} onClick={() => act(o.key)} title={o.effect || undefined}>
              {o.label.replace(/^Put it in\s+/i, '')}
            </button>
          ))}
        </div>
      )}
      {big && main.some(o => o.effect) && (
        <ul className="effects">
          {main.filter(o => o.effect).map(o => <li key={o.key}><b>{o.label}:</b> {o.effect}</li>)}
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

// Plan cards for an ask that named no project: "In PM: go ahead with …?" and a
// first facts line saying who picked it. The project goes up top, plainly.
export function planWhere(d: Decision): { project: string; rest: string; pick: 'planner' | 'guessed' | null; why: string } | null {
  if (d.kind !== 'plan') return null;
  const m = d.question.match(/^In (.+?): (.+)$/);
  if (!m) return null;
  const first = d.facts.split('\n')[0] ?? '';
  const pick = /^In .+?: a guess\b/.test(first) ? 'guessed' : /^In .+?: the planner picked it/.test(first) ? 'planner' : null;
  const why = pick === 'planner' ? (first.match(/the planner picked it \((.+)\), since/)?.[1] ?? '') : '';
  const rest = m[2].charAt(0).toUpperCase() + m[2].slice(1);
  return { project: m[1], rest, pick, why };
}

// The merge card after failed checks: "Failed: cmd (exit 1, 12s)", "Last lines:" and the
// tail, then plain lines (and the line about a change editing its own checks).
export function parseChecksFailed(facts: string): { failed: string; tail: string; rest: string[]; edits: string } | null {
  const lines = facts.split('\n');
  const failed = lines[0]?.match(/^Failed: (.+)$/)?.[1];
  const at = lines.findIndex(l => /^Last lines:\s*$/.test(l));
  if (!failed || at === -1) return null;
  const end = lines.findIndex((l, i) => i > at && (/^It was unverified because/.test(l) || /^This change edits the tests/.test(l)));
  const tail = lines.slice(at + 1, end === -1 ? undefined : end).join('\n').replace(/\s+$/, '');
  const after = end === -1 ? [] : lines.slice(end).filter(l => l.trim());
  const edits = after.find(l => /^This change edits the tests/.test(l)) ?? '';
  return { failed, tail, rest: after.filter(l => l !== edits), edits };
}

// Facts, read well: lines as lines, "- " runs as lists (routing cards list their
// changes this way), and a failed-checks tail in monospace.
function Facts({ d, skipWhere }: { d: Decision; skipWhere: boolean }) {
  if (!d.facts) return null;
  const failed = d.kind === 'merge' ? parseChecksFailed(d.facts) : null;
  if (failed) {
    return (
      <div className="decision-facts facts-failed">
        <p><span className="bad-text">✗</span> <code>{failed.failed}</code></p>
        {failed.tail && <pre className="facts-tail" aria-label="Last lines of the failing check">{failed.tail}</pre>}
        {failed.rest.map((l, i) => <p key={i}>{l}</p>)}
        {failed.edits && <p className="facts-edits"><span className="tag tag-quiet-warn">edits its own checks</span> {failed.edits.replace(/^This change edits the tests the checks run:\s*/, '')}</p>}
      </div>
    );
  }
  let lines = d.facts.split('\n');
  if (skipWhere && /^In .+?: /.test(lines[0] ?? '')) lines = lines.slice(1);
  const blocks: ({ list: string[] } | { p: string })[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = l.match(/^\s*[-•]\s+(.*)$/);
    const last = blocks[blocks.length - 1];
    if (m) { if (last && 'list' in last) last.list.push(m[1]); else blocks.push({ list: [m[1]] }); }
    else blocks.push({ p: l });
  }
  if (blocks.length === 1 && 'p' in blocks[0]) return <p className="decision-facts">{blocks[0].p}</p>;
  const editsLine = (t: string) => /^This change edits the tests/.test(t);
  return (
    <div className={`decision-facts${d.group_key === 'routing' ? ' facts-routing' : ''}`}>
      {blocks.map((b, i) => ('list' in b
        ? <ul key={i} className="facts-list">{b.list.map((x, j) => <li key={j}>{x}</li>)}</ul>
        : editsLine(b.p)
          ? <p key={i} className="facts-edits"><span className="tag tag-quiet-warn">edits its own checks</span> {b.p.replace(/^This change edits the tests the checks run:\s*/, '')}</p>
          : <p key={i}>{b.p}</p>))}
    </div>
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
