// One item, evidence first: what needs you on it, what was asked, what was done
// (the handoff), checks and review, the change itself, the plan, every run with
// what it really ran as, and a way into the real tool. Live while open.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { HqEvent, ItemAction, ItemDetail, ItemSummary, Note, Run } from '../api/types';
import { CopyButton, Empty, ErrorLine, Kbd, Loading, RiskTag, Section, StatePill, WhoTag } from '../components/bits';
import { DecisionCard } from '../components/DecisionCard';
import { DiffView } from '../components/DiffView';
import { ChecksHeld, EditsChecksTag, ItemChip, Waiting } from '../components/ItemChip';
import { useEvents, useLive } from '../live/store';
import { checkEditFiles, eventLine, eventMark, foldFlags, heldByLine, isProgress, progressLine, type ItemFlags } from '../lib/events';
import { ago, between, clock, isLimitError, limitText, isLoginError, loginText, money, when } from '../lib/format';
import { hasModifier, isTyping } from '../lib/keys';
import { useNow } from '../lib/useNow';
import { useUi } from '../lib/ui';

const ACTIVE = ['new', 'planning', 'queued', 'running', 'checking'];

export function ItemPage() {
  const { id: idParam } = useParams();
  const id = Number(idParam);
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveLines, setLiveLines] = useState<HqEvent[]>([]);
  const { toast } = useUi();
  const timer = useRef<number | undefined>(undefined);
  const now = useNow(5_000);

  const load = useCallback(async () => {
    try {
      const d = await api.item(id);
      setDetail(d);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [id]);

  useEffect(() => {
    setDetail(null);
    setLiveLines([]);
    if (Number.isInteger(id)) load(); else setError('Not an item number');
  }, [id, load]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // Only events about this item (or its pieces) touch the page. A progress line
  // is added in place; anything else re-reads the item, debounced.
  const childIds = useMemo(() => new Set(detail?.children.map(c => c.id) ?? []), [detail]);
  useEvents(ev => {
    if (!ev.item_id || (ev.item_id !== id && !childIds.has(ev.item_id))) return;
    if (isProgress(ev)) {
      const line = progressLine(ev);
      if (ev.item_id === id) setLiveLines(l => [ev, ...l.filter(x => x.id !== ev.id)].slice(0, 30));
      setDetail(d => {
        if (!d) return d;
        if (ev.item_id === id) return { ...d, item: { ...d.item, latest_line: line } };
        return { ...d, children: d.children.map(c => (c.id === ev.item_id ? { ...c, latest_line: line } : c)) };
      });
      return;
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(load, 300);
  });

  if (error && !detail) return <ErrorLine error={error} retry={load} />;
  if (!detail) return <Loading what={`Opening #${idParam}`} />;

  const { item, project } = detail;
  const runs = [...detail.runs].sort((a, b) => b.id - a.id);
  const latestHandoffRun = runs.find(r => r.handoff);
  const openDecisions = detail.decisions.filter(d => d.status === 'open');
  const pastDecisions = detail.decisions.filter(d => d.status !== 'open');
  const checkNotes = detail.notes.filter(n => n.kind === 'check');
  const reviewNotes = detail.notes.filter(n => n.kind === 'review').sort((a, b) => b.id - a.id);
  const ownerNotes = detail.notes.filter(n => n.kind === 'owner').sort((a, b) => a.id - b.id);
  const otherNotes = detail.notes.filter(n => !['check', 'review', 'handoff', 'owner'].includes(n.kind));
  const verdict = reviewNotes.map(n => parseReview(n.body)).find(v => v.verdict !== null);
  const limitRun = runs[0] && isLimitError(runs[0].error) ? runs[0] : null;
  const loginRun = runs[0] && isLoginError(runs[0].error) ? runs[0] : null;
  const events = [...detail.events].sort((a, b) => b.id - a.id);
  const checkEvents = events.filter(e => e.type.startsWith('check'));
  const progress = mergeLines(liveLines, events.filter(isProgress));
  const active = ACTIVE.includes(item.state);
  const wheels = runs.filter(r => r.wheel);
  // Read from this item's own history (oldest first), so it's right even before the stream says anything.
  const flags: ItemFlags = [...events].reverse().reduce((f, e) => foldFlags(f, e), {} as Record<number, ItemFlags>)[item.id] ?? {};
  const editsEvent = events.find(e => e.type === 'item.checks_edited');  // the newest says it best
  const checkEdits = editsEvent ? checkEditFiles(editsEvent) : [];
  const held = item.state === 'checking' && (flags.checksHeld ?? heldByLine(item.latest_line));
  const heldEvent = held ? events.find(e => e.type === 'item.waiting' && e.data?.checks_held) : undefined;

  return (
    <div className="item-page">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/">Home</Link> / <Link to={`/projects/${project.id}`}>{project.name}</Link> / <span>#{item.id}</span>
        {item.origin_id ? <> · <span className="muted">follow-up of</span> <Link to={`/items/${item.origin_id}`}>#{item.origin_id}</Link></> : null}
      </nav>

      <header className="item-head">
        <h1>{item.title}</h1>
        <div className="item-meta">
          <StatePill state={item.state} />
          <span className="muted">{item.kind}</span>
          <WhoTag who={item.teammate_name ?? item.teammate} model={item.model} effort={item.effort} warn={item.ran_as_warning} />
          {held ? <ChecksHeld /> : item.waiting_on && <Waiting on={item.waiting_on} />}
          {(flags.checksEdited || checkEdits.length > 0) && <EditsChecksTag />}
          {verdict?.verdict === 'good' && <span className="tag tag-green" title="The reviewer's verdict">reviewer: looks good</span>}
          {verdict?.verdict === 'concerns' && <span className="tag tag-amber" title="The reviewer's verdict">reviewer: concerns</span>}
          {item.risks.map(r => <RiskTag key={r} risk={r} />)}
          {item.outside_text === 1 && <span className="tag" title="Built from text that came from outside (email, web, reviews)">outside text</span>}
          {item.branch && <span className="mono small muted">{item.branch}</span>}
          <span className="muted push">{item.attempts} {item.attempts === 1 ? 'run' : 'runs'} · {ago(item.created_at, now)} old</span>
          <Priority id={item.id} priority={item.priority} onDone={load} />
          {wheels.length > 0 && <TakeWheelButton runs={runs} />}
        </div>
      </header>

      {limitRun && !['done', 'cancelled', 'undone'].includes(item.state) && (
        <div className="banner banner-limit" role="status">
          <span><b>Resting until a usage limit resets.</b> {limitText(limitRun.error) || 'The vendor limit was reached.'} Nothing failed; the box picks it up again by itself.</span>
          <button className="btn btn-small" onClick={() => { void api.itemAction(item.id, 'retry').then(() => { toast('Trying now', 'good'); void load(); }, err => toast(errorText(err), 'bad')); }} title="If the limit is still there, it simply waits again">Try now</button>
        </div>
      )}

      {loginRun && !['done', 'cancelled', 'undone'].includes(item.state) && (
        <div className="banner banner-limit" role="status">
          <span><b>Waiting for a sign-in on the box.</b> {loginText(loginRun.error) || 'The tool isn\'t signed in.'} Nothing failed. Sign the tool in as the <code>hq</code> user (for Claude: <code>claude setup-token</code>), then press Resume or Retry; the box also checks every 15 minutes.</span>
        </div>
      )}

      {held && (
        <div className="banner banner-limit" role="status">
          <span><b>Its checks wait for the runner.</b> The work is done; the box can't start the checks as the runner user yet{heldEvent ? <> ({heldReason(heldEvent.summary)})</> : null}. Nothing failed, and nothing is redone. They run by themselves once the runner check passes.</span>
        </div>
      )}

      {openDecisions.length > 0 && (
        <div className="decisions item-decisions">
          {openDecisions.map(d => <DecisionCard key={d.id} d={d} big showItemLink={false} />)}
        </div>
      )}

      <div className="item-grid">
        <div className="item-main">
          <Section title="Asked">
            <blockquote className="asked">
              <p>{item.body || item.title}</p>
              <footer className="muted small">{sourceLabel(item.source)} · {clock(item.created_at)}</footer>
            </blockquote>
          </Section>

          {ownerNotes.length > 0 && (
            <Section title="Your words" count={ownerNotes.length}>
              {ownerNotes.map(n => (
                <blockquote key={n.id} className="your-words">
                  <p>{n.body}</p>
                  <footer className="muted small">You · {clock(n.created_at)}</footer>
                </blockquote>
              ))}
            </Section>
          )}

          {item.result && (
            <Section title={item.kind === 'question' || item.kind === 'research' ? 'Answer' : 'Result'}>
              <p className="result">{item.result}</p>
            </Section>
          )}

          {latestHandoffRun?.handoff && <HandoffView run={latestHandoffRun} />}

          {reviewNotes.length > 0 && <ReviewerView notes={reviewNotes} />}

          {(active || progress.length > 0) && (
            <Section title="Progress" right={active ? <span className="live-tag">live</span> : undefined}>
              {item.latest_line && <p className="chip-line full">{item.latest_line}</p>}
              {progress.length > 0 ? (
                <ol className="progress-lines">
                  {progress.slice(0, 12).map(e => <li key={e.id}><span className="muted mono small">{clock(e.ts)}</span> {progressLine(e)}</li>)}
                </ol>
              ) : !item.latest_line && <Empty>No progress lines yet.</Empty>}
            </Section>
          )}

          {(checkNotes.length > 0 || checkEvents.length > 0 || project.checks.length > 0 || checkEdits.length > 0) && (
            <Section title="Checks">
              {checkEdits.length > 0 && (
                <div className="check-edits">
                  <p><EditsChecksTag /> This change edits files its checks lean on, so a pass partly checks itself. Look at what changed in them.</p>
                  <ul>{checkEdits.map(f => <li key={f.path}><span className="mono">{f.path}</span>{f.why && <span className="muted small"> · {f.why}</span>}</li>)}</ul>
                </div>
              )}
              {checkNotes.length === 0 && checkEvents.length === 0
                ? <p className="muted">Not run yet. This project checks: {project.checks.map((c, i) => <span key={c}>{i > 0 && ' · '}<code>{c}</code></span>)}</p>
                : (
                  <>
                    {checkEvents.map(e => <CheckLine key={e.id} ev={e} />)}
                    {checkNotes.map(n => <NoteBlock key={n.id} n={n} mono />)}
                  </>
                )}
            </Section>
          )}

          <Changes id={item.id} detail={detail} />

          {item.plan && <PlanView detail={detail} />}

          <Section title="Runs" count={runs.length}>
            {runs.length === 0 ? <Empty>No runs yet.</Empty> : runs.map(r => <RunCard key={r.id} run={r} now={now} />)}
          </Section>

          <FollowUps detail={detail} now={now} />

          {detail.children.length > 0 && (
            <Section title="Pieces" count={detail.children.length}>
              <div className="chips">{detail.children.map(c => <ItemChip key={c.id} item={c} now={now} />)}</div>
            </Section>
          )}

          {otherNotes.length > 0 && (
            <Section title="Notes">{otherNotes.map(n => <NoteBlock key={n.id} n={n} />)}</Section>
          )}

          {pastDecisions.length > 0 && (
            <Section title="Answered">
              <ul className="past-decisions">
                {pastDecisions.map(d => (
                  <li key={d.id}>
                    {d.question} → <b>{d.options.find(o => o.key === d.answer)?.label ?? d.answer ?? d.status}</b>
                    <span className="muted small"> {d.answered_via ? `via ${d.answered_via}` : ''} {clock(d.answered_at)}</span>
                    {d.answer_note && <blockquote className="your-words your-words-inline"><p>{d.answer_note}</p></blockquote>}
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>

        <aside className="item-side">
          <Section title="Take the wheel" id="wheel">
            {wheels.length === 0
              ? <p className="muted small">No live session to take over yet. When a teammate starts, its session shows up here.</p>
              : wheels.map(r => <WheelView key={r.id} run={r} />)}
          </Section>
          <Section title="Timeline" count={events.length}>
            {events.length === 0 ? <Empty>No events.</Empty> : (
              <ol className="timeline">
                {events.slice(0, 60).map(e => (
                  <li key={e.id} className={`imp-${e.importance}`}>
                    <span className="muted small mono">{clock(e.ts)}</span>
                    <span>{eventMark(e) && <span className="ev-mark" aria-hidden>{eventMark(e)} </span>}{eventLine(e)}</span>
                    <span className="muted small">{e.actor}</span>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </aside>
      </div>

      <ActionBar detail={detail} onDone={load} />
    </div>
  );
}

// "…as hq-runner: sudo: a password is required" → the part after the colon.
function heldReason(summary: string): string {
  const m = summary.match(/as \S+?: (.+)$/);
  return m ? m[1] : "the runner check hasn't passed";
}

// Follow-ups filed from this item (the box sends them as `follow_ups`; an older box
// doesn't, so then they're found by `origin_id` among recent items, or there are none).
function FollowUps({ detail, now }: { detail: ItemDetail; now: number }) {
  const id = detail.item.id;
  const given = detail.follow_ups;
  const [found, setFound] = useState<ItemSummary[] | null>(null);
  useEffect(() => {
    if (given) return;
    let live = true;
    api.items({ limit: 500 }).then(({ items }) => {
      if (live) setFound(items.filter(i => i.origin_id === id));
    }, () => { if (live) setFound([]); });
    return () => { live = false; };
  }, [id, given, detail.item.updated_at]);
  const list = given ?? found ?? [];
  if (!list.length) return null;
  return (
    <Section title="Follow-ups" count={list.length}>
      <div className="chips">{list.map(c => <ItemChip key={c.id} item={c} now={now} showProject={c.project_id !== detail.item.project_id} />)}</div>
    </Section>
  );
}

function mergeLines(live: HqEvent[], stored: HqEvent[]): HqEvent[] {
  const seen = new Set<number>();
  return [...live, ...stored].filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true))).sort((a, b) => b.id - a.id);
}

function sourceLabel(s: string): string {
  switch (s) {
    case 'owner': return 'You, at the desk';
    case 'grokbot': return 'You, via Grok Bot';
    case 'teammate': return 'Filed by a teammate';
    case 'muse': return 'Filed by Muse';
    case 'duet': return 'Filed by Duet';
    default: return 'Filed by the box';
  }
}

function Priority({ id, priority, onDone }: { id: number; priority: number; onDone: () => void }) {
  const { toast } = useUi();
  const go = async (a: 'raise' | 'lower') => {
    try { await api.itemAction(id, a); onDone(); } catch (err) { toast(errorText(err), 'bad'); }
  };
  return (
    <span className="priority" aria-label={`Priority ${priority}`}>
      <button className="icon-btn" onClick={() => go('lower')} aria-label="Lower priority" title="Lower priority">−</button>
      <span className="small" title="Priority (higher goes first)">p{priority}</span>
      <button className="icon-btn" onClick={() => go('raise')} aria-label="Raise priority" title="Raise priority">+</button>
    </span>
  );
}

function HandoffView({ run }: { run: Run }) {
  const h = run.handoff!;
  return (
    <section className="section handoff" aria-label="Handoff">
      <header className="section-head">
        <h2>Handoff</h2>
        <span className="muted small">{run.teammate} · {run.ran_as?.model ?? run.model_requested} · run #{run.id}</span>
      </header>
      <dl className="handoff-grid">
        <dt>Did</dt><dd>{h.did || <span className="muted">—</span>}</dd>
        <dt>Evidence</dt><dd>{h.evidence || <span className="muted">none given</span>}</dd>
        <dt>Not done</dt><dd>{h.not_done || <span className="muted">nothing</span>}</dd>
        <dt className="unsure">Unsure</dt><dd className="unsure">{h.unsure || <span className="muted">nothing</span>}</dd>
        <dt>Next</dt><dd>{h.next || <span className="muted">—</span>}</dd>
        <dt>Review</dt><dd>{h.review_wanted ? <>Wanted{h.review_reason ? `: ${h.review_reason}` : ''}</> : <span className="muted">Teammate chose none{h.review_reason ? ` (${h.review_reason})` : ''}</span>}</dd>
        {h.lesson && <><dt>Lesson</dt><dd>{h.lesson}</dd></>}
      </dl>
      {h.follow_ups && h.follow_ups.length > 0 && (
        <div className="follow-ups">
          <h3>Follow-ups filed</h3>
          <ul>{h.follow_ups.map((f, i) => <li key={i}><b>{f.title}</b>{f.project && <span className="muted"> ({f.project})</span>} — {f.body}</li>)}</ul>
        </div>
      )}
    </section>
  );
}

// The reviewer's note as the box writes it: "Reviewer: looks good. …" or
// "Reviewer has concerns. …" followed by "- concern" lines. Anything else
// (couldn't run, no verdict) is shown as a plain note.
interface Review { verdict: 'good' | 'concerns' | null; summary: string; concerns: string[] }

function parseReview(body: string): Review {
  const lines = body.split('\n');
  const head = lines[0] ?? '';
  const concerns = lines.slice(1).filter(l => /^\s*[-*•]\s+/.test(l)).map(l => l.replace(/^\s*[-*•]\s+/, ''));
  const rest = lines.slice(1).filter(l => l.trim() && !/^\s*[-*•]\s+/.test(l)).join(' ');
  let m = head.match(/^Reviewer:\s*looks good\.?\s*(.*)$/i);
  if (m) return { verdict: 'good', summary: [m[1], rest].filter(Boolean).join(' '), concerns };
  m = head.match(/^Reviewer has concerns\.?\s*(.*)$/i);
  if (m) return { verdict: 'concerns', summary: [m[1], rest].filter(Boolean).join(' '), concerns };
  return { verdict: null, summary: body, concerns: [] };
}

function ReviewerView({ notes }: { notes: Note[] }) {
  const [latest, ...older] = notes;
  const r = parseReview(latest.body);
  return (
    <section className={`section reviewer reviewer-${r.verdict ?? 'none'}`} aria-label="Reviewer">
      <header className="section-head">
        <h2>Reviewer</h2>
        <span className="muted small">{latest.author} · {clock(latest.created_at)}</span>
      </header>
      {r.verdict ? (
        <>
          <p className="verdict">
            <span className={`verdict-mark verdict-${r.verdict}`}>{r.verdict === 'good' ? '✓ Looks good' : '△ Has concerns'}</span>
            {r.summary && <span> {r.summary}</span>}
          </p>
          {r.concerns.length > 0 && <ul className="concerns">{r.concerns.map((c, i) => <li key={i}>{c}</li>)}</ul>}
        </>
      ) : <p className="note-body muted">{latest.body}</p>}
      {older.length > 0 && (
        <details className="older-reviews">
          <summary className="small muted">{older.length} earlier {older.length === 1 ? 'review' : 'reviews'}</summary>
          {older.map(n => <NoteBlock key={n.id} n={n} />)}
        </details>
      )}
    </section>
  );
}

// Take the wheel: open the live session, or copy the command that resumes it.
function useTakeWheel(runs: Run[]): () => void {
  const { toast } = useUi();
  return useCallback(() => {
    const run = [...runs].sort((a, b) => b.id - a.id).find(r => r.wheel);
    if (!run?.wheel) { toast('No live session to take over yet. It shows up once a teammate starts.', 'info'); return; }
    const w = run.wheel;
    if (w.kind === 'url') {
      window.open(w.value, '_blank', 'noopener,noreferrer');
      toast(`Opened: ${w.label}`, 'good');
      return;
    }
    copyText(w.value).then(
      () => toast(`Copied. Paste it in a terminal: ${w.label.toLowerCase()}`, 'good'),
      () => toast('Couldn’t copy; the command is in “Take the wheel” below.', 'info'),
    );
    document.getElementById('wheel')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [runs, toast]);
}

async function copyText(text: string): Promise<void> {
  try { await navigator.clipboard.writeText(text); return; } catch { /* fall back */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try { if (!document.execCommand('copy')) throw new Error('copy refused'); } finally { ta.remove(); }
}

function TakeWheelButton({ runs }: { runs: Run[] }) {
  const take = useTakeWheel(runs);
  return <button className="btn btn-small" onClick={take} title="Take the wheel (w)">Take the wheel <Kbd>w</Kbd></button>;
}

function CheckLine({ ev }: { ev: HqEvent }) {
  const ok = typeof ev.data?.ok === 'boolean' ? ev.data.ok : /\.(passed|ok)$/.test(ev.type) ? true : /\.(failed|error)$/.test(ev.type) ? false : undefined;
  const mark = ok === true ? '✓' : ok === false ? '✗' : '•';
  return (
    <p className={`check-line ${ok === true ? 'good' : ok === false ? 'bad' : ''}`}>
      <span aria-hidden>{mark}</span> {ev.summary} <span className="muted small">{clock(ev.ts)}</span>
    </p>
  );
}

function NoteBlock({ n, mono = false }: { n: Note; mono?: boolean }) {
  return (
    <div className="note">
      <div className="muted small">{n.author} · {n.kind} · {clock(n.created_at)}</div>
      {mono ? <pre className="note-pre">{n.body}</pre> : <p className="note-body">{n.body}</p>}
    </div>
  );
}

function Changes({ id, detail }: { id: number; detail: ItemDetail }) {
  const [open, setOpen] = useState(false);
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stat = detail.diffstat;

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && patch === null) {
      try { setPatch((await api.diff(id)).patch); setError(null); } catch (err) { setError(errorText(err)); }
    }
  };

  if (!stat && !detail.item.branch) return null;
  const added = stat?.files.reduce((a, f) => a + f.added, 0) ?? 0;
  const removed = stat?.files.reduce((a, f) => a + f.removed, 0) ?? 0;

  return (
    <Section title="Changes" right={stat && <span className="small"><span className="add">+{added}</span> <span className="del">−{removed}</span></span>}>
      {stat?.summary && <p>{stat.summary}</p>}
      {stat && stat.files.length > 0 && (
        <ul className="diffstat">
          {stat.files.map(f => (
            <li key={f.path}>
              <span className="mono">{f.path}</span>
              <span className="push add">+{f.added}</span>
              <span className="del">−{f.removed}</span>
              <span className="bar" aria-hidden><i className="bar-add" style={{ width: `${barW(f.added, added + removed)}%` }} /><i className="bar-del" style={{ width: `${barW(f.removed, added + removed)}%` }} /></span>
            </li>
          ))}
        </ul>
      )}
      <button className="btn btn-small" onClick={toggle} aria-expanded={open}>{open ? 'Hide diff' : 'Show diff'}</button>
      {open && (error ? <ErrorLine error={error} /> : patch === null ? <Loading what="Reading the diff" /> : <DiffView patch={patch} />)}
    </Section>
  );
}

function barW(n: number, total: number): number {
  return total ? Math.max(n ? 3 : 0, Math.round((n / total) * 100)) : 0;
}

function PlanView({ detail }: { detail: ItemDetail }) {
  const plan = detail.item.plan!;
  return (
    <Section title="Plan">
      {plan.project_pick && (
        <p className="small">
          <span className="muted">In</span> <b>{detail.project.name}</b>{' '}
          {plan.project_pick === 'guessed'
            ? <><span className="tag tag-amber">guessed</span> <span className="muted">you didn't name a project and no planner could pick, so it went to the most recently active one</span></>
            : <span className="muted">the planner picked it{plan.project_why ? ` (${plan.project_why})` : ''}, since you didn't name a project</span>}
        </p>
      )}
      <p>{plan.summary}</p>
      {plan.answer && <p className="answer">{plan.answer}</p>}
      {(plan.estimate || plan.needs_owner) && (
        <p className="muted small">
          {plan.estimate && <>Estimate: {plan.estimate}. </>}
          {plan.needs_owner && <>Needs you: {plan.needs_owner}</>}
        </p>
      )}
      <ol className="pieces">
        {plan.pieces.map((p, i) => (
          <li key={i} className="piece">
            <div className="row">
              <b>{p.title}</b>
              <WhoTag who={p.teammate} model={p.model} effort={p.effort} />
              {p.attempts && p.attempts > 1 && <span className="tag">best of {p.attempts}</span>}
              {p.review && <span className="tag">review suggested</span>}
              {p.risks.map(r => <RiskTag key={r} risk={r} />)}
            </div>
            <p className="small">{p.brief}</p>
            <p className="small"><span className="muted">Done when:</span> {p.done_when}</p>
          </li>
        ))}
      </ol>
    </Section>
  );
}

const STATUS_HELP: Record<string, string> = {
  unverified: "Unverified: the run said it finished, but some steps were refused or there's no proof. Read the denials and the log before trusting it.",
  timeout: 'Timed out: it hit the runaway guard, not a quality limit.',
  failed: 'Failed.',
};

function RunCard({ run, now }: { run: Run; now: number }) {
  const ra = run.ran_as;
  const warnings = ra?.warnings ?? [];
  const running = run.status === 'running' || run.status === 'starting';
  const limited = isLimitError(run.error);
  const signedOut = isLoginError(run.error);
  const modelMismatch = ra?.model && run.model_requested && !ra.model.toLowerCase().includes(run.model_requested.toLowerCase());
  return (
    <article className={`run ${limited || signedOut ? 'run-limit' : `run-${run.status}`}`}>
      <div className="row">
        <b>#{run.id}</b>
        <span className="tag">{run.role}</span>
        <span>{run.teammate}</span>
        {limited || signedOut
          ? <span className="status status-limit">{signedOut ? 'waiting for a sign-in' : 'waiting on a limit'}</span>
          : <span className={`status status-${run.status}`}>{run.status}</span>}
        <span className="muted small push">
          {money(run.cost_usd)} · {run.turns ?? '—'} turns · {running ? `${between(run.started_at, null)} so far` : between(run.started_at, run.ended_at)}
          {running && run.last_output_at && <> · last output {when(run.last_output_at, now)}</>}
        </span>
      </div>
      <p className="ran-as">
        <span className="muted">Asked for</span> {run.model_requested} · {run.effort_requested}
        {' '}<span className="muted">· Ran as</span>{' '}
        {ra ? (
          <>
            <span className={modelMismatch ? 'warn-text' : ''}>{ra.model ?? '?'}</span>
            {' · '}{ra.effort ?? '?'}
            {ra.permission_mode && <> · {ra.permission_mode}</>}
            {ra.user && <> · as {ra.user}</>}
            {ra.tools != null && <> · {ra.tools} tools</>}
            {ra.skills != null && <> · {ra.skills} skills</>}
            {ra.mcp_servers && ra.mcp_servers.length > 0 && (
              <> · MCP {ra.mcp_servers.map(m => <span key={m.name} className={m.status === 'connected' ? '' : 'warn-text'}>{m.name}{m.status !== 'connected' ? ` (${m.status})` : ''} </span>)}</>
            )}
            {ra.version && <span className="muted"> · v{ra.version}</span>}
          </>
        ) : <span className="muted">not reported yet</span>}
      </p>
      {warnings.length > 0 && (
        <ul className="warnings" role="alert">{warnings.map((w, i) => <li key={i}>⚠ {w}</li>)}</ul>
      )}
      {limited
        ? <p className="status-help status-limit-help">Paused for a usage limit: {limitText(run.error) || 'the vendor limit was reached'}. That's a wait, not a failure; the box picks it up again when the limit resets.</p>
        : signedOut
          ? <p className="status-help status-limit-help">Couldn't start: the tool isn't signed in on the box ({loginText(run.error) || 'not signed in'}). That's a wait, not a failure; it picks up once it's signed in.</p>
          : STATUS_HELP[run.status] && <p className={`status-help status-${run.status}`}>{STATUS_HELP[run.status]}</p>}
      {run.denials.length > 0 && (
        <div className="denials"><b>Refused steps:</b><ul>{run.denials.map((d, i) => <li key={i} className="mono small">{d}</li>)}</ul></div>
      )}
      {run.error && !limited && !signedOut && <p className="error-line">{run.error}</p>}
      {run.result_text && !run.handoff && <p className="small">{run.result_text.slice(0, 600)}</p>}
      <LogViewer runId={run.id} live={running} />
    </article>
  );
}

function LogViewer({ runId, live }: { runId: number; live: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [tail, setTail] = useState(400);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);

  const load = useCallback(async (n: number) => {
    try { setText(await api.runLog(runId, n)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [runId]);

  useEffect(() => {
    if (!open) return;
    load(tail);
    if (!live) return;
    const t = window.setInterval(() => load(tail), 5000);
    return () => window.clearInterval(t);
  }, [open, tail, live, load]);

  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div className="log">
      <button className="btn-link small" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? '▾ Hide raw log' : '▸ Raw log'}</button>
      {open && (
        <>
          <div className="row small">
            <span className="muted">last</span>
            {[400, 2000, 10000].map(n => <button key={n} className={`btn btn-small ${tail === n ? 'btn-on' : 'btn-quiet'}`} onClick={() => setTail(n)}>{n} lines</button>)}
            <button className="btn btn-small btn-quiet push" onClick={() => load(tail)}>Refresh</button>
            {text && <CopyButton text={text} />}
          </div>
          {error ? <ErrorLine error={error} /> : <pre ref={preRef} className="log-pre">{text === null ? 'Loading…' : text || '(empty)'}</pre>}
        </>
      )}
    </div>
  );
}

function WheelView({ run }: { run: Run }) {
  const w = run.wheel!;
  return (
    <div className="wheel">
      <div className="small"><b>{w.label}</b> <span className="muted">run #{run.id} · {run.teammate} · {run.status}</span></div>
      {w.kind === 'url' ? (
        <a className="btn btn-small" href={w.value} target="_blank" rel="noreferrer noopener">Open session ↗</a>
      ) : (
        <div className="row">
          <code className="wheel-cmd">{w.value}</code>
          <CopyButton text={w.value} />
        </div>
      )}
    </div>
  );
}

function ActionBar({ detail, onDone }: { detail: ItemDetail; onDone: () => void }) {
  const { item } = detail;
  const { toast, confirm, modalOpen } = useUi();
  const { refreshBoard } = useLive();
  const [compose, setCompose] = useState<'changes' | 'reply' | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<ItemAction | null>(null);  // the action on its way
  const takeWheel = useTakeWheel(detail.runs);

  const s = item.state;
  const reviewable = ['review', 'waiting_owner', 'unverified', 'checking'].includes(s) && !!item.branch;
  const running = ['running', 'checking', 'planning'].includes(s);
  const ended = ['failed', 'stuck', 'unverified', 'cancelled', 'undone'].includes(s);
  const finished = ['done', 'cancelled', 'undone'].includes(s);
  const undoable = s === 'done' && !!item.merge_sha;
  const hasWheel = detail.runs.some(r => r.wheel);

  const act = useCallback(async (action: ItemAction, text?: string, ask?: { title: string; body?: string; ok: string; danger?: boolean }) => {
    if (ask && !(await confirm(ask))) return;
    setBusy(action);
    try {
      await api.itemAction(item.id, action, text);
      toast(action === 'merge' && s === 'unverified' ? 'Running the checks first; it merges if they pass' : ACTION_DONE[action] ?? 'Done', 'good');
      setCompose(null);
      setNote('');
      onDone();
      refreshBoard();
    } catch (err) {
      toast(errorText(err), 'bad');
    } finally {
      setBusy(null);
    }
  }, [confirm, item.id, onDone, refreshBoard, toast, s]);

  const undo = useCallback(() => {
    if (!undoable) { toast(`Nothing merged to undo on #${item.id}.`, 'info'); return; }
    void act('undo', undefined, { title: `Undo #${item.id}?`, body: 'The box opens and merges a revert, then tells you. You can redo it later.', ok: 'Undo it' });
  }, [act, item.id, toast, undoable]);

  // w take the wheel · u undo · r reply/steer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen || busy || isTyping(e) || hasModifier(e) || e.defaultPrevented) return;
      if (e.key === 'w') { e.preventDefault(); takeWheel(); return; }
      if (e.key === 'u') { e.preventDefault(); undo(); return; }
      if (e.key === 'r') { e.preventDefault(); setCompose('reply'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalOpen, busy, takeWheel, undo]);

  return (
    <div className="action-bar" role="toolbar" aria-label="Item actions">
      {compose && (
        <form className="composer" onSubmit={e => { e.preventDefault(); if (note.trim()) act(compose, note.trim()); }}>
          <textarea
            autoFocus
            rows={3}
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder={compose === 'changes' ? 'What should change? Plain words; it goes back to whoever built it.' : 'Say it in plain words; it goes to whoever has the item (a steer if it is running).'}
            aria-label={compose === 'changes' ? 'Changes wanted' : 'Reply'}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && note.trim()) { e.preventDefault(); act(compose, note.trim()); }
              if (e.key === 'Escape') { e.stopPropagation(); setCompose(null); }
            }}
          />
          <div className="row">
            <span className="muted small hide-narrow">⌘↵ to send</span>
            <button type="button" className="btn btn-quiet push" onClick={() => setCompose(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={!!busy || !note.trim()} aria-busy={busy === compose || undefined}>{compose === 'changes' ? 'Send back' : 'Send'}</button>
          </div>
        </form>
      )}
      <div className="action-buttons">
        {reviewable && <button className="btn btn-primary" disabled={!!busy} aria-busy={busy === 'merge' || undefined} onClick={() => act('merge')} title={s === 'unverified' ? 'Runs the checks first; merges only if they pass' : undefined}>{s === 'unverified' ? 'Check and merge' : 'Merge'}</button>}
        {reviewable && s === 'unverified' && (
          <button className="btn btn-deliberate" disabled={!!busy} aria-busy={busy === 'merge_anyway' || undefined}
            onClick={() => act('merge_anyway', undefined, { title: `Merge #${item.id} without its checks?`, body: 'It was never verified, and this skips the checks. It goes into the main branch as it is; Undo stays one tap away.', ok: 'Merge anyway', danger: true })}>
            Merge anyway…
          </button>
        )}
        {reviewable && <button className="btn" disabled={!!busy} onClick={() => setCompose('changes')}>Ask for changes</button>}
        <button className="btn" disabled={!!busy} onClick={() => setCompose('reply')} title="r">{running ? 'Steer' : 'Reply'}</button>
        {hasWheel && <button className="btn" disabled={!!busy} onClick={takeWheel} title="w">Take the wheel</button>}
        {ended && <button className="btn" disabled={!!busy} aria-busy={busy === 'retry' || undefined} onClick={() => act('retry')}>Retry</button>}
        {undoable && <button className="btn" disabled={!!busy} aria-busy={busy === 'undo' || undefined} onClick={undo} title="u">Undo</button>}
        {running && <button className="btn" disabled={!!busy} aria-busy={busy === 'stop' || undefined} onClick={() => act('stop', undefined, { title: `Stop the run on #${item.id}?`, body: 'You can retry after.', ok: 'Stop it' })}>Stop</button>}
        {!finished && <button className="btn btn-quiet push" disabled={!!busy} aria-busy={busy === 'cancel' || undefined} onClick={() => act('cancel', undefined, { title: `Cancel #${item.id}?`, body: 'Any run on it stops and its cards close.', ok: 'Cancel item', danger: true })}>Cancel item</button>}
      </div>
    </div>
  );
}

const ACTION_DONE: Partial<Record<ItemAction, string>> = {
  merge: 'Merging', merge_anyway: 'Merging without the checks', changes: 'Sent back with your notes', undo: 'Undoing: a revert is on its way', retry: 'Retrying',
  cancel: 'Cancelled', reply: 'Sent', stop: 'Stopping', raise: 'Raised', lower: 'Lowered',
};
