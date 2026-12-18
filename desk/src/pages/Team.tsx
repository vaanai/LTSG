// Team: who's on the team, what each is good at and doing now, and the record
// (teammate × model × kind) shown as plain information, plus recent lessons.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { RecordRow, TeamView } from '../api/types';
import { Empty, ErrorLine, Loading, Section } from '../components/bits';
import { useEvents } from '../live/store';
import { useDebounced } from '../lib/debounce';
import { isProgress } from '../lib/events';
import { fullTime, money, pct, when } from '../lib/format';
import { useUi } from '../lib/ui';

export function Team() {
  const [team, setTeam] = useState<TeamView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.team().then(t => { setTeam(t); setError(null); }, err => setError(errorText(err)));
  useEffect(() => { load(); }, []);
  const reload = useDebounced(load, 800);
  useEvents(ev => { if (!isProgress(ev) && (ev.type.startsWith('run.') || ev.type.startsWith('item.') || ev.type.startsWith('routing.'))) reload(); });

  if (error && !team) return <ErrorLine error={error} retry={load} />;
  if (!team) return <Loading what="Reading the team" />;

  return (
    <div className="team">
      <h1>Team</h1>
      <div className="teammates">
        {[...team.teammates].sort((a, b) => Number(b.enabled) - Number(a.enabled)).map(t => (
          <article key={t.id} className={`teammate${t.enabled ? '' : ' off'}`}>
            <div className="row">
              <h2>{t.name}</h2>
              <span className="tag">{t.vendor}</span>
              {!t.enabled && <span className="tag">off</span>}
            </div>
            <p className="small">{t.good_at}</p>
            <p className="small muted">Models: {t.models.map(m => <span key={m} className={m === t.default_model ? 'b' : ''}>{m} </span>)}· default effort {t.default_effort}</p>
            <p className="small">
              <b>{t.active_runs}</b> working · <b>{t.queued}</b> queued · up to {t.max_parallel} at once
              {' '}<Link to={`/runs?teammate=${encodeURIComponent(t.id)}`} className="btn-link">runs →</Link>
            </p>
          </article>
        ))}
      </div>

      <Routing routing={team.routing ?? null} />

      <Record rows={team.record} />

      <Section title="Recent lessons" count={team.lessons.length}>
        {team.lessons.length === 0 ? <Empty>No lessons written down yet.</Empty> : (
          <ul className="lessons">
            {team.lessons.map(n => (
              <li key={n.id}>
                <p>{n.body}</p>
                <span className="muted small">{n.author}{n.project_id ? ` · ${n.project_id}` : ''}{n.item_id ? <> · <Link to={`/items/${n.item_id}`}>#{n.item_id}</Link></> : null} · {when(n.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

// Who gets which work: the guidance he approved from a weekly look (the planner
// reads it every plan), and a way to have the look now instead of on Monday.
function Routing({ routing }: { routing: NonNullable<TeamView['routing']> | null }) {
  const { toast } = useUi();
  const [asked, setAsked] = useState(false);
  useEvents(ev => {
    if (!asked) return;
    if (ev.type === 'routing.quiet') { setAsked(false); toast(ev.summary || 'The look found nothing worth changing', 'info'); }
    else if (ev.type === 'decision.opened' && /who gets which work/i.test(ev.summary)) { setAsked(false); toast('The weekly look is on the deck', 'needs', undefined, { href: '/deck' }); }
  });
  const look = async () => {
    setAsked(true);
    try { await api.control('weekly_look'); toast('The planner is looking at the record. A card comes if it would change anything.', 'info', undefined, { key: 'weekly-look' }); }
    catch (err) { setAsked(false); toast(errorText(err), 'bad'); }
  };
  const lines = routing?.text.split('\n').map(l => l.trim()).filter(Boolean) ?? [];
  const listed = lines.length > 1 && lines.every(l => /^[-•]\s+/.test(l));
  return (
    <Section title="Who gets which work" right={<button className="btn btn-small" onClick={look} disabled={asked} aria-busy={asked || undefined} title="The weekly look, now">Look now</button>}>
      {!routing ? (
        <p className="muted">No routing guidance yet: the planner goes by what each teammate is good at and the record. A look comes once a week (or press Look now); you approve what it proposes before anything changes.</p>
      ) : (
        <>
          {listed
            ? <ul className="routing-lines">{lines.map((l, i) => <li key={i}>{l.replace(/^[-•]\s+/, '')}</li>)}</ul>
            : lines.map((l, i) => <p key={i} className="routing-line">{l}</p>)}
          <p className="muted small">You approved this <span title={fullTime(routing.approved_at)}>{when(routing.approved_at)}</span>. The planner reads it every time it plans, until a later look replaces it.</p>
        </>
      )}
    </Section>
  );
}

type SortKey = 'who' | 'runs' | 'merged' | 'undone' | 'cost' | 'minutes';

function Record({ rows }: { rows: RecordRow[] }) {
  const [sort, setSort] = useState<SortKey>('runs');
  const sorted = useMemo(() => {
    const val = (r: RecordRow): number | string => {
      switch (sort) {
        case 'who': return `${r.teammate} ${r.model} ${r.kind}`;
        case 'merged': return r.runs ? r.merged / r.runs : 0;
        case 'undone': return r.merged ? r.undone / r.merged : 0;
        case 'cost': return r.avg_cost_usd ?? 0;
        case 'minutes': return r.avg_minutes ?? 0;
        default: return r.runs;
      }
    };
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      return typeof x === 'string' ? x.localeCompare(String(y)) : (y as number) - x;
    });
  }, [rows, sort]);

  const skipped = rows.reduce((a, r) => a + r.review_skipped, 0);
  const skippedUndone = rows.reduce((a, r) => a + r.review_skipped_undone, 0);
  const reviewed = rows.reduce((a, r) => a + r.review_asked, 0);

  const Th = ({ k, children, title }: { k: SortKey; children: string; title?: string }) => (
    <th scope="col" title={title} aria-sort={sort === k ? 'descending' : undefined}>
      <button className="th-btn" onClick={() => setSort(k)}>{children}{sort === k ? ' ↓' : ''}</button>
    </th>
  );

  return (
    <Section title="Record" right={<span className="muted small">what happened to each teammate's work; information, not a score</span>}>
      {rows.length === 0 ? <Empty>No runs recorded yet.</Empty> : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <Th k="who">Who · model · kind</Th>
                  <Th k="runs">Runs</Th>
                  <Th k="merged" title="Merged / runs">Merged</Th>
                  <Th k="undone" title="Undone after merging">Undone</Th>
                  <th scope="col">Failed</th>
                  <th scope="col" title="Claimed success without proof, or steps refused">Unverified</th>
                  <th scope="col" title="Asked for a review / chose to skip one">Review asked · skipped</th>
                  <Th k="cost">Avg cost</Th>
                  <Th k="minutes">Avg time</Th>
                </tr>
              </thead>
              <tbody>
                {sorted.map(r => (
                  <tr key={`${r.teammate}-${r.model}-${r.kind}`}>
                    <th scope="row"><b>{r.teammate}</b> · {r.model} <span className="muted">· {r.kind}</span></th>
                    <td>{r.runs}</td>
                    <td>{r.merged} <span className="muted small">{r.runs ? pct(r.merged / r.runs) : ''}</span></td>
                    <td>{r.undone}</td>
                    <td>{r.failed}</td>
                    <td>{r.unverified}</td>
                    <td>{r.review_asked} · {r.review_skipped}{r.review_skipped_undone ? <span className="muted small"> ({r.review_skipped_undone} undone)</span> : null}</td>
                    <td>{money(r.avg_cost_usd)}</td>
                    <td>{r.avg_minutes == null ? '—' : `${Math.round(r.avg_minutes)}m`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Review skipped by the teammate's own choice: {skipped}{skipped ? `, of which ${skippedUndone} later undone (${pct(skippedUndone / skipped)})` : ''}. Reviews asked for: {reviewed}.
          </p>
        </>
      )}
    </Section>
  );
}
