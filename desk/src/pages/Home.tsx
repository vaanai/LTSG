// Home: the company by state. What needs you comes first and biggest; then
// what's moving (a lane per project), stuck, waiting, done today; meters and
// the four numbers sit small at the bottom. Rows take j/k, space peeks.
// With no projects yet, a calm welcome with the New project form instead.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { Board, Decision, ItemSummary, SinceView } from '../api/types';
import { Empty, ErrorLine, Kbd, Loading, Section } from '../components/bits';
import { DecisionCard, kindLabel, shorten } from '../components/DecisionCard';
import { ItemChip } from '../components/ItemChip';
import { Logo } from '../components/Logo';
import { useLive } from '../live/store';
import { ago, dur, money, pct, plural, when } from '../lib/format';
import { CMD_K } from '../lib/keys';
import { useRowKeys } from '../lib/rows';
import { useNow } from '../lib/useNow';
import { useUi } from '../lib/ui';
import { NewProject } from './Projects';

export function Home() {
  const { board, boardError, refreshBoard, projects, projectsLoaded } = useLive();
  const { modalOpen } = useUi();
  const now = useNow();
  const rootRef = useRef<HTMLDivElement>(null);
  useRowKeys(rootRef, modalOpen);
  if (!board) return boardError ? <ErrorLine error={boardError} retry={refreshBoard} /> : <Loading what="Reading the board" />;
  const projectName = (id: string | null) => projects.find(p => p.id === id)?.name ?? id ?? undefined;
  const firstRun = projectsLoaded && projects.length === 0;

  if (firstRun) {
    return (
      <div className="home" ref={rootRef} data-rows>
        <ControlBanner board={board} />
        <TeamHint />
        <Welcome />
        {board.needs_you.length > 0 && <NeedsYou decisions={board.needs_you} projectName={projectName} />}
      </div>
    );
  }

  return (
    <div className="home" ref={rootRef} data-rows>
      <Greeting board={board} now={now} />
      <ControlBanner board={board} />
      <TeamHint />
      <SinceBanner />
      {boardError && <ErrorLine error={`Board may be out of date: ${boardError}`} retry={refreshBoard} />}
      <div className="home-grid">
        <div className="home-main">
          <NeedsYou decisions={board.needs_you} projectName={projectName} />
          <Moving items={board.moving} now={now} />
        </div>
        <aside className="home-side">
          <Section title="Stuck" count={board.stuck.length} className={board.stuck.length ? 'section-amber' : ''}>
            {board.stuck.length === 0 ? <Empty>Nothing stuck.</Empty> : (
              <div className="chips">{board.stuck.map(i => <StuckRow key={i.id} item={i} now={now} />)}</div>
            )}
          </Section>
          <Section title="Waiting" count={board.waiting.length}>
            {board.waiting.length === 0 ? <Empty>Nothing queued.</Empty> : (
              <div className="chips">{board.waiting.map(i => <ItemChip key={i.id} item={i} now={now} showProject />)}</div>
            )}
          </Section>
          <DoneToday items={board.done_today} now={now} />
          <Meters board={board} />
        </aside>
      </div>
    </div>
  );
}

// One line on top: hello, and the company in a sentence.
function Greeting({ board, now }: { board: Board; now: number }) {
  const { settings } = useLive();
  const name = settings?.settings.owner_name;
  const h = new Date(now).getHours();
  const hello = h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const needs = board.needs_you.length;
  const parts = [
    needs ? `${plural(needs, 'decision')} for you` : 'nothing needs you',
    board.moving.length ? `${board.moving.length} moving` : 'nothing moving',
    board.stuck.length ? `${board.stuck.length} stuck` : '',
    board.done_today.length ? `${board.done_today.length} done today` : '',
  ].filter(Boolean);
  return (
    <header className="greeting">
      <h1>{hello}{name ? `, ${name}` : ''}.</h1>
      <p className="muted">{parts.join(' · ')}{needs === 0 && !board.stuck.length ? '. Let it go; the team has it.' : '.'}</p>
    </header>
  );
}

// First run: what this is and what to do, in three lines, with the form right here.
function Welcome() {
  const { openCommand } = useUi();
  const [done, setDone] = useState(false);
  return (
    <section className="welcome" aria-labelledby="welcome-h">
      <div className="welcome-mark"><Logo size={44} /></div>
      <h1 id="welcome-h">Welcome to your company.</h1>
      <ol className="welcome-steps">
        <li><b>Add a project:</b> a name, where its repo lives on the box, and what you want from it, in your own words.</li>
        <li><b>Or just say it:</b> press <Kbd>{CMD_K}</Kbd> and type “new project: voice notes to a weekly plan”. The planner sets it up.</li>
        <li><b>Then talk to the team.</b> Anything you type becomes planned work; only real decisions come back to you, here.</li>
      </ol>
      {!done && <NewProject onDone={() => setDone(true)} intro={false} />}
      <p className="row">
        <button className="btn btn-quiet" onClick={() => openCommand('new project: ')}>Say it instead</button>
        <Link className="btn btn-quiet" to="/settings">See how the box is set up</Link>
      </p>
    </section>
  );
}

// Only pull teammates (Duet, Muse) are on: nothing starts by itself. Say so once, calmly.
function TeamHint() {
  const { settings } = useLive();
  const [hidden, setHidden] = useState(() => sessionStorage.getItem('ltsg.teamhint') === '1');
  if (!settings || hidden) return null;
  const team = settings.settings.teammates ?? [];
  const pushers = team.filter(t => t.enabled && t.adapter !== 'pull');
  if (pushers.length > 0) return null;
  const pulls = team.filter(t => t.enabled && t.adapter === 'pull').map(t => t.name);
  return (
    <div className="banner banner-hint" role="status">
      <span>
        {pulls.length
          ? <>Only {pulls.join(' and ')} {pulls.length === 1 ? 'is' : 'are'} on, and {pulls.length === 1 ? 'it picks' : 'they pick'} up work when {pulls.length === 1 ? 'it checks' : 'they check'} in. </>
          : <>No teammates are on yet. </>}
        Turn on Claude Code or Grok in the box's settings so work starts by itself.
      </span>
      <span className="push row">
        <Link className="btn btn-small" to="/settings">Settings</Link>
        <button className="icon-btn" aria-label="Hide for now" onClick={() => { sessionStorage.setItem('ltsg.teamhint', '1'); setHidden(true); }}>×</button>
      </span>
    </div>
  );
}

function ControlBanner({ board }: { board: Board }) {
  const { refreshBoard } = useLive();
  const { toast } = useUi();
  if (!board.paused && !board.quiet) return null;
  const run = async (action: 'resume' | 'normal') => {
    try { await api.control(action); refreshBoard(); } catch (err) { toast(errorText(err), 'bad'); }
  };
  return (
    <div className={`banner ${board.paused ? 'banner-stop' : 'banner-quiet'}`} role="status">
      {board.paused
        ? <span><b>Everything is paused.</b> Nothing new starts; runs already going finish.</span>
        : <span><b>Quiet.</b> Grok Bot holds anything non-urgent; alarms still come through.</span>}
      <span className="push row">
        {board.paused && <button className="btn btn-primary" onClick={() => run('resume')}>Resume</button>}
        {board.quiet && <button className="btn" onClick={() => run('normal')}>Back to normal</button>}
      </span>
    </div>
  );
}

const SINCE_KEY = 'ltsg.since.dismissed';

function SinceBanner() {
  const [params, setParams] = useSearchParams();
  const forced = params.get('since') === '1';
  const [view, setView] = useState<SinceView | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => localStorage.getItem(SINCE_KEY));

  useEffect(() => {
    api.since().then(setView).catch(() => {});
  }, [forced]);

  if (!view) return null;
  const meaningful = view.done.length > 0 || view.alarms.length > 0 || view.lines.length > 1
    || (view.lines.length === 1 && !/^nothing new/i.test(view.lines[0]));
  const hidden = !forced && (dismissed === view.since || !meaningful);
  if (hidden) return null;

  const close = () => {
    localStorage.setItem(SINCE_KEY, view.since);
    setDismissed(view.since);
    if (forced) { params.delete('since'); setParams(params, { replace: true }); }
  };

  return (
    <section className="since" aria-label="Since you left">
      <div className="row">
        <h2>Since you left <span className="muted small">{when(view.since)}</span></h2>
        <Link className="btn btn-small btn-quiet push" to="/since">Everything</Link>
        <button className="btn btn-small" onClick={close}>Got it</button>
      </div>
      {view.lines.length === 0 ? <p className="muted">Nothing new. The team kept quiet.</p> : (
        <ul>{view.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
      )}
      {view.alarms.length > 0 && (
        <ul className="alarms">{view.alarms.map(a => <li key={a.id}><b>Alarm:</b> {a.summary} <span className="muted">{when(a.ts)}</span></li>)}</ul>
      )}
      {view.done.length > 0 && (
        <p className="small">
          Done: {view.done.slice(0, 6).map((i, n) => (
            <span key={i.id}>{n > 0 && ' · '}<Link to={`/items/${i.id}`}>#{i.id} {shorten(i.title, 40)}</Link></span>
          ))}{view.done.length > 6 && ` · +${view.done.length - 6} more`}
        </p>
      )}
    </section>
  );
}

interface Group { key: string; label: string; decisions: Decision[] }

function groupDecisions(ds: Decision[]): Group[] {
  const map = new Map<string, Group>();
  for (const d of ds) {
    // A card with no default that asks for a deliberate call (merge failing work anyway)
    // stands on its own, so its facts are read, not skimmed in a batch.
    const alone = !d.default_key && d.options.some(o => o.key === 'merge_anyway');
    const key = alone ? `own:${d.id}` : d.group_key ?? `kind:${d.kind}`;
    let g = map.get(key);
    if (!g) { g = { key, label: d.group_key ?? kindLabel(d.kind), decisions: [] }; map.set(key, g); }
    g.decisions.push(d);
  }
  // Risky groups first, then bigger groups, then older.
  const weight = (g: Group) => (g.decisions.some(d => d.risk !== 'reversible') ? 0 : 1);
  return [...map.values()].sort((a, b) => weight(a) - weight(b) || b.decisions.length - a.decisions.length);
}

function groupTitle(g: Group): string {
  const n = g.decisions.length;
  const kinds = new Set(g.decisions.map(d => d.kind));
  if (kinds.size === 1) {
    switch (g.decisions[0].kind) {
      case 'merge': return `Merge ${n} changes`;
      case 'plan': return `${n} plans ready to start`;
      case 'question': return `${n} questions`;
      case 'unverified': return `${n} unverified results`;
      case 'stuck': return `${n} stuck items`;
    }
  }
  return `${n} × ${g.label}`;
}

function NeedsYou({ decisions, projectName }: { decisions: Decision[]; projectName: (id: string | null) => string | undefined }) {
  const groups = useMemo(() => groupDecisions(decisions), [decisions]);
  return (
    <Section
      title="Needs you"
      count={decisions.length}
      className="section-needs"
      right={decisions.length > 0 && <Link className="btn btn-small" to="/deck">Open deck <span className="muted">g d</span></Link>}
    >
      {decisions.length === 0 ? <Empty>Nothing needs you. The team is on it.</Empty> : (
        <div className="decisions">
          {groups.map(g => g.decisions.length === 1
            ? <DecisionCard key={g.key} d={g.decisions[0]} projectName={projectName(g.decisions[0].project_id)} row />
            : <DecisionGroup key={g.key} g={g} projectName={projectName} />)}
        </div>
      )}
    </Section>
  );
}

function DecisionGroup({ g, projectName }: { g: Group; projectName: (id: string | null) => string | undefined }) {
  const [open, setOpen] = useState(false);
  const { refreshBoard, setBoard } = useLive();
  const { toast } = useUi();
  const reversible = g.decisions.filter(d => d.risk === 'reversible' && d.default_key);
  const risky = g.decisions.length - reversible.length;
  const [approving, setApproving] = useState(false);

  const approveAll = async () => {
    if (approving) return;
    setApproving(true);
    const ids = reversible.map(d => d.id);
    setBoard(b => ({ ...b, needs_you: b.needs_you.filter(d => !ids.includes(d.id)) }));
    try {
      const r = await api.batch(ids);
      toast(`Answered ${plural(r.answered.length, 'card')} with defaults${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`, 'good');
    } catch (err) { toast(errorText(err), 'bad'); } finally { setApproving(false); refreshBoard(); }
  };

  return (
    <article className="decision-group" tabIndex={0} data-row aria-label={groupTitle(g)}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return;
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setOpen(o => !o); }
      }}>
      <div className="row">
        <h3>{groupTitle(g)}</h3>
        <span className="muted small">{risky > 0 ? `${reversible.length} reversible · ${risky} need their own answer` : 'all reversible'}</span>
      </div>
      <ul className="group-lines">
        {g.decisions.map(d => (
          <li key={d.id}>
            <span className={`risk-dot risk-${d.risk}`} aria-label={d.risk} />
            {d.question}
            {d.default_key && <span className="muted small"> · default {d.options.find(o => o.key === d.default_key)?.label}</span>}
          </li>
        ))}
      </ul>
      <div className="row">
        {reversible.length > 0 && <button className="btn btn-primary" onClick={approveAll} disabled={approving} aria-busy={approving || undefined}>Approve {reversible.length} with defaults</button>}
        <button className="btn" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Hide cards' : 'One by one'}</button>
      </div>
      {open && <div className="decisions nested">{g.decisions.map(d => <DecisionCard key={d.id} d={d} projectName={projectName(d.project_id)} row />)}</div>}
    </article>
  );
}

function Moving({ items, now }: { items: ItemSummary[]; now: number }) {
  const lanes = useMemo(() => {
    const m = new Map<string, { name: string; items: ItemSummary[] }>();
    for (const i of items) {
      const l = m.get(i.project_id) ?? { name: i.project_name, items: [] };
      l.items.push(i);
      m.set(i.project_id, l);
    }
    return [...m.entries()];
  }, [items]);
  return (
    <Section title="Moving" count={items.length}>
      {items.length === 0 ? <Empty>Nothing running right now. Ask for something with the command bar.</Empty> : (
        <div className="lanes">
          {lanes.map(([id, l]) => (
            <div className="lane" key={id}>
              <Link to={`/projects/${id}`} className="lane-name">{l.name}</Link>
              <div className="chips">{l.items.map(i => <ItemChip key={i.id} item={i} now={now} />)}</div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function StuckRow({ item, now }: { item: ItemSummary; now: number }) {
  const why = item.state === 'stuck'
    ? `No news for ${ago(item.last_event_at, now)}${item.waiting_on ? ` · waits on ${item.waiting_on}` : ''}`
    : item.state === 'unverified'
      ? 'Said it finished, but steps were refused or proof is missing'
      : `Gave up after ${plural(item.attempts, 'try', 'tries')}`;
  return (
    <div className="stuck-row">
      <ItemChip item={item} now={now} showProject />
      <p className="why">{why}</p>
    </div>
  );
}

function DoneToday({ items, now }: { items: ItemSummary[]; now: number }) {
  const merged = items.filter(i => i.merge_sha && i.state === 'done').length;
  const undone = items.filter(i => i.state === 'undone').length;
  return (
    <Section title="Done today" count={items.length} right={<span className="muted small">merged {merged} · undone {undone}</span>}>
      {items.length === 0 ? <Empty>Nothing finished yet today.</Empty> : (
        <ul className="done-list">
          {items.map(i => (
            <li key={i.id}>
              <Link to={`/items/${i.id}`} data-row><span className="muted">#{i.id}</span> {i.title}</Link>
              <span className="muted small"> {i.project_name}{i.state === 'undone' ? ' · undone' : i.merge_sha ? ' · merged' : ''} · {when(i.updated_at, now)}</span>
              {i.result && <p className="small muted">{shorten(i.result, 140)}</p>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Meters({ board }: { board: Board }) {
  const { meters: m, numbers: n } = board;
  return (
    <section className="meters" aria-label="Meters">
      <div className="meter-row">
        <Meter label="Runs today" value={String(m.runs_today)} />
        <Meter label="Active" value={String(m.active_runs)} />
        <Meter label="Spend today" value={money(m.cost_today_usd)} />
        <Meter label="This week" value={money(m.cost_week_usd)} />
      </div>
      <p className="small meters-links"><Link to="/since">Since you left →</Link> <span className="muted">· <Kbd>?</Kbd> for keys</span></p>
      <div className="numbers" aria-label="The four numbers, last 7 days">
        <span title="Median minutes from asking to a teammate starting">pickup {n.pickup_minutes_median == null ? '—' : dur(n.pickup_minutes_median * 60)}</span>
        <span title="Retries per change">retries/change {n.retries_per_change == null ? '—' : n.retries_per_change.toFixed(1)}</span>
        <span title="Share of merges later undone">undo rate {pct(n.undo_rate)}</span>
        <span title="Decisions you made in 7 days">your calls {n.owner_decisions_7d}</span>
      </div>
    </section>
  );
}

function Meter({ label, value }: { label: string; value: string }) {
  return <div className="meter"><span className="meter-v">{value}</span><span className="meter-l">{label}</span></div>;
}
