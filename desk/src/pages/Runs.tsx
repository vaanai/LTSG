// Runs: every run the box started, searchable. Rarely needed, always there.
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { Run } from '../api/types';
import { Empty, ErrorLine, Loading } from '../components/bits';
import { useEvents } from '../live/store';
import { useDebounced } from '../lib/debounce';
import { isProgress } from '../lib/events';
import { between, clock, isLimitError, limitText, isLoginError, loginText, money } from '../lib/format';

const STATUSES = ['starting', 'running', 'succeeded', 'failed', 'unverified', 'cancelled', 'timeout'];

export function Runs() {
  const [params, setParams] = useSearchParams();
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(200);
  const teammate = params.get('teammate') ?? '';
  const status = params.get('status') ?? '';
  const q = params.get('q') ?? '';

  const load = () => api.runs({ limit, teammate: teammate || undefined }).then(r => { setRuns(r.runs); setError(null); }, err => setError(errorText(err)));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [limit, teammate]);
  const reload = useDebounced(load, 1000);
  useEvents(ev => { if (ev.type.startsWith('run.') && !isProgress(ev)) reload(); });

  const set = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v); else p.delete(k);
    setParams(p, { replace: true });
  };

  const teammates = useMemo(() => [...new Set((runs ?? []).map(r => r.teammate))].sort(), [runs]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (runs ?? []).filter(r => {
      if (status && r.status !== status) return false;
      if (!needle) return true;
      return [r.id, r.item_id, r.teammate, r.model_requested, r.ran_as?.model, r.effort_requested, r.role, r.status, r.project_id, r.error, r.result_text]
        .some(v => v != null && String(v).toLowerCase().includes(needle));
    });
  }, [runs, q, status]);

  return (
    <div className="runs">
      <h1>Runs</h1>
      <div className="filters">
        <input type="search" value={q} onChange={e => set('q', e.target.value)} placeholder="Search model, item, error…" aria-label="Search runs" />
        <select value={teammate} onChange={e => set('teammate', e.target.value)} aria-label="Teammate">
          <option value="">Everyone</option>
          {[...new Set([...teammates, ...(teammate ? [teammate] : [])])].map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select value={status} onChange={e => set('status', e.target.value)} aria-label="Status">
          <option value="">Any status</option>
          {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {error && !runs ? <ErrorLine error={error} retry={load} /> : runs === null ? <Loading /> : shown.length === 0 ? <Empty>No runs match.</Empty> : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Run</th><th scope="col">Item</th><th scope="col">Who</th><th scope="col">Model · effort</th>
                <th scope="col">Status</th><th scope="col">Cost</th><th scope="col">Time</th><th scope="col">Started</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(r => {
                const warn = (r.ran_as?.warnings.length ?? 0) > 0;
                return (
                  <tr key={r.id}>
                    <td>#{r.id} <span className="muted small">{r.role}</span></td>
                    <td><Link to={`/items/${r.item_id}`}>#{r.item_id}</Link> <span className="muted small">{r.project_id}</span></td>
                    <td>{r.teammate}</td>
                    <td className={warn ? 'warn-text' : ''} title={warn ? r.ran_as!.warnings.join('\n') : undefined}>
                      {warn && '⚠ '}{r.ran_as?.model ?? r.model_requested} · {r.ran_as?.effort ?? r.effort_requested}
                    </td>
                    <td>{isLimitError(r.error)
                      ? <span className="status status-limit" title={limitText(r.error)}>waiting (limit)</span>
                      : isLoginError(r.error)
                        ? <span className="status status-limit" title={loginText(r.error)}>waiting (sign-in)</span>
                        : <span className={`status status-${r.status}`}>{r.status}</span>}</td>
                    <td>{money(r.cost_usd)}</td>
                    <td>{between(r.started_at, r.ended_at)}</td>
                    <td className="muted small">{clock(r.started_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {runs && runs.length >= limit && <button className="btn" onClick={() => setLimit(l => Math.min(500, l + 200))}>Load more</button>}
    </div>
  );
}
