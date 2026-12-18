// The command bar: talk to the company in plain words. Anything typed goes to
// the planner (POST /api/ask), which works out what kind of thing it is. A few
// words are handled right here: pause, resume, quiet, normal, since I left.
// After sending, the new item is followed live until its plan card shows up,
// and that card can be answered without leaving the bar.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { ControlAction, ItemDetail } from '../api/types';
import { useEvents, useLive } from '../live/store';
import { isProgress, progressLine } from '../lib/events';
import { useUi } from '../lib/ui';
import { StatePill, WhoTag } from './bits';
import { DecisionCard } from './DecisionCard';

interface Quick { re: RegExp; label: string; run: 'control' | 'since' | 'go'; action?: ControlAction; to?: string }

const QUICK: Quick[] = [
  { re: /^(pause|stop)( everything| all)?\.?$/i, label: 'Pause everything', run: 'control', action: 'pause' },
  { re: /^(resume|unpause|start again|go again)( everything| all)?\.?$/i, label: 'Resume', run: 'control', action: 'resume' },
  { re: /^(quiet|be quiet|quiet mode|hush)\.?$/i, label: 'Quiet (Grok Bot holds anything non-urgent)', run: 'control', action: 'quiet' },
  { re: /^(normal|unquiet|loud|normal mode)\.?$/i, label: 'Normal (quiet off)', run: 'control', action: 'normal' },
  { re: /^(since i left|since|what happened|catch me up)\??\.?$/i, label: 'Since I left', run: 'since' },
  { re: /^(deck|decisions|open deck)$/i, label: 'Open the deck', run: 'go', to: '/deck' },
  { re: /^(launch|new run)$/i, label: 'Open Launch', run: 'go', to: '/launch' },
  { re: /^(new project|add project|add a project)$/i, label: 'Add a project', run: 'go', to: '/projects?new=1' },
];

const HINTS = ['pause everything', 'resume', 'quiet', 'normal', 'since I left'];

// What an empty bar suggests: one of each kind of thing the planner takes.
// A tap fills the box (never sends), so it can be edited first.
function examples(projectNames: string[]): { kind: string; text: string }[] {
  const [a = 'the app', b = a] = projectNames;
  return [
    { kind: 'change', text: `In ${a}, make the empty states calmer and say what to do next` },
    { kind: 'question', text: `What changed in ${b} since yesterday, and is anything stuck?` },
    { kind: 'research', text: 'Research the three best ways to get 12 Play testers this week' },
    { kind: 'fix', text: `Find why ${b}'s tests got slower and fix it` },
  ];
}

export function CommandBar() {
  const { commandOpen, closeCommand, commandPrefill, toast } = useUi();
  const { projects, refreshBoard } = useLive();
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [followId, setFollowId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (commandOpen) {
      setText(commandPrefill);
      setError(null);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [commandOpen, commandPrefill]);

  const loadDetail = useCallback(async (id: number) => {
    try { setDetail(await api.item(id)); } catch { /* keep the last one */ }
  }, []);

  // Follow the new item: a progress line just updates the line; anything else refetches.
  useEvents(ev => {
    if (!followId || ev.item_id !== followId) return;
    if (isProgress(ev)) {
      setDetail(d => (d ? { ...d, item: { ...d.item, latest_line: progressLine(ev) } } : d));
      return;
    }
    loadDetail(followId);
  });

  if (!commandOpen) return null;

  const quick = QUICK.find(q => q.re.test(text.trim()));

  const submit = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setError(null);
    if (quick) {
      if (quick.run === 'go' && quick.to) { navigate(quick.to); closeCommand(); setText(''); return; }
      if (quick.run === 'since') { navigate('/since'); closeCommand(); setText(''); return; }
      setBusy(true);
      try {
        const r = await api.control(quick.action!);
        toast(r.paused ? 'Everything is paused' : r.quiet ? 'Quiet: Grok Bot holds anything non-urgent' : 'Running normally', 'good');
        refreshBoard();
        closeCommand();
        setText('');
      } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
      return;
    }
    setBusy(true);
    try {
      const { item } = await api.ask(t, project || undefined);
      setFollowId(item.id);
      setDetail(null);
      loadDetail(item.id);
      setText('');
      refreshBoard();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const openDecision = detail?.decisions.find(d => d.status === 'open');

  return (
    <div className="overlay overlay-command" role="dialog" aria-modal="true" aria-label="Ask the company" onMouseDown={e => { if (e.target === e.currentTarget) closeCommand(); }}>
      <div className="command">
        <div className="command-top">
          <span className="muted small">Ask or start anything</span>
          <button className="icon-btn push" onClick={closeCommand} aria-label="Close">×</button>
        </div>
        <form onSubmit={e => { e.preventDefault(); submit(); }}>
          <textarea
            ref={inputRef}
            className="command-input"
            value={text}
            rows={Math.min(6, Math.max(1, text.split('\n').length))}
            placeholder="Say what you want, in plain words…"
            aria-label="What do you want?"
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); closeCommand(); }
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
            }}
          />
          <div className="command-row">
            <label className="chip-select">
              <span className="sr-only">Project</span>
              <select value={project} onChange={e => setProject(e.target.value)} aria-label="Project">
                <option value="">Let the planner decide</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <span className="muted small push">{quick ? <>↵ {quick.label}</> : <>↵ send · ⇧↵ new line · esc close</>}</span>
            <button className="btn btn-primary" disabled={busy || !text.trim()} aria-busy={busy || undefined}>{busy ? 'Sending' : quick ? quick.label.split(' (')[0] : 'Send'}</button>
          </div>
        </form>
        {error && <p className="error-line" role="alert">{error}</p>}
        {!text && !followId && (
          <div className="command-examples" aria-label="Examples">
            <p className="label">Try</p>
            {examples(projects.map(p => p.name.replace(/\s*\(.*\)$/, ''))).map(x => (
              <button key={x.text} type="button" className="example" onClick={() => { setText(x.text); inputRef.current?.focus(); }}>
                <span className="example-kind">{x.kind}</span><span>{x.text}</span>
              </button>
            ))}
          </div>
        )}
        {!text && !followId && (
          <div className="command-hints">
            <span className="muted small">Also works here:</span>
            {HINTS.map(h => <button key={h} className="btn btn-small btn-quiet" onClick={() => { setText(h); inputRef.current?.focus(); }}>{h}</button>)}
          </div>
        )}
        {followId && (
          <div className="command-follow" aria-live="polite">
            {!detail ? <p className="muted">Filed as #{followId}. The planner is on it…</p> : (
              <>
                <div className="row">
                  <StatePill state={detail.item.state} />
                  <Link to={`/items/${followId}`} onClick={closeCommand} className="chip-title">
                    <span className="muted">#{followId}</span> {detail.item.title}
                  </Link>
                  <span className="muted small push">{detail.item.project_name}</span>
                </div>
                {detail.item.plan?.summary && <p>{detail.item.plan.summary}</p>}
                {detail.item.plan?.answer && <p className="answer">{detail.item.plan.answer}</p>}
                {detail.item.latest_line && <p className="chip-line">{detail.item.latest_line}</p>}
                {detail.item.plan?.pieces.map((p, i) => (
                  <div key={i} className="piece-mini"><b>{p.title}</b> <WhoTag who={p.teammate} model={p.model} effort={p.effort} /></div>
                ))}
                {openDecision && <DecisionCard d={openDecision} showItemLink={false} />}
                {!openDecision && ['new', 'planning'].includes(detail.item.state) && <p className="muted small">The plan card will show up here and on Home.</p>}
              </>
            )}
            <div className="row">
              <button className="btn btn-small btn-quiet" onClick={() => { setFollowId(null); setDetail(null); inputRef.current?.focus(); }}>Ask something else</button>
              <Link className="btn btn-small btn-quiet push" to={`/items/${followId}`} onClick={closeCommand}>Open item</Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
