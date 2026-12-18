// Settings: read-only view of how the box is set up and which secrets are set.
// Changes go in hq.settings.json (in the box's folder, or the file HQ_SETTINGS
// names) and .env on the box.
import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api/client';
import type { BackupsView } from '../api/types';
import { Loading, Section } from '../components/bits';
import { useEvents, useLive } from '../live/store';
import { bytes, fullTime, plural, when } from '../lib/format';
import { appHref } from '../lib/href';
import { getTheme, setTheme, type Theme } from '../lib/theme';
import { useUi } from '../lib/ui';

export function Settings() {
  const { settings, board, refreshBoard } = useLive();
  const { toast } = useUi();
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [theme, setThemeState] = useState<Theme>(getTheme);
  const pickTheme = (t: Theme) => { setTheme(t); setThemeState(t); };

  const control = async (action: 'pause' | 'resume' | 'quiet' | 'normal' | 'restart') => {
    try {
      const r = await api.control(action);
      toast(action === 'restart' ? 'The box is restarting. The desk reconnects by itself.' : r.paused ? 'Everything is paused' : r.quiet ? 'Quiet' : 'Running normally', 'good');
      refreshBoard();
    } catch (err) { toast(errorText(err), 'bad'); }
  };

  if (!settings) return <Loading what="Reading settings" />;
  const s = settings.settings;
  const { teammates, ...rest } = s;

  return (
    <div className="settings">
      <h1>Settings</h1>
      <Section title="Controls">
        <div className="row wrap">
          {board?.paused
            ? <button className="btn btn-primary" onClick={() => control('resume')}>Resume everything</button>
            : <button className="btn btn-stop" onClick={() => control('pause')}>Pause everything</button>}
          {board?.quiet
            ? <button className="btn" onClick={() => control('normal')}>Back to normal</button>
            : <button className="btn" onClick={() => control('quiet')}>Quiet</button>}
          {!confirmRestart
            ? <button className="btn push" onClick={() => setConfirmRestart(true)}>Restart box…</button>
            : (
              <span className="row push">
                <span className="small">Restart the box? Running work is stopped cleanly and resumes after.</span>
                <button className="btn btn-danger" onClick={() => { setConfirmRestart(false); control('restart'); }}>Restart</button>
                <button className="btn btn-quiet" onClick={() => setConfirmRestart(false)}>Cancel</button>
              </span>
            )}
        </div>
        <p className="row"><button className="btn btn-quiet btn-small" onClick={async () => { try { await api.logout(); } finally { location.assign(appHref('/login')); } }}>Sign out of the desk</button></p>
        <p className="muted small">Pause stops anything new from starting; runs already going finish. Quiet has Grok Bot hold anything non-urgent.</p>
      </Section>

      <Backups />

      <Section title="Look">
        <div className="seg theme-seg" role="radiogroup" aria-label="Theme">
          {(['system', 'light', 'dark'] as const).map(t => (
            <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} onClick={() => pickTheme(t)}>
              {t === 'system' ? 'Match the device' : t === 'light' ? 'Light' : 'Dark'}
            </button>
          ))}
        </div>
        <p className="muted small">Kept on this device only.</p>
      </Section>

      <Section title="Secrets" right={<span className="muted small">values are never shown</span>}>
        <ul className="secrets">
          {Object.entries(settings.secrets_set).sort().map(([k, v]) => (
            <li key={k}><span className={`secret-dot ${v ? 'on' : ''}`} aria-label={v ? 'set' : 'not set'} /> <span className="mono">{k}</span> <span className="muted small">{v ? 'set' : 'not set'}</span></li>
          ))}
        </ul>
        <p className="muted small">Set these in <code>.env</code> on the box (see <code>.env.example</code>).</p>
      </Section>

      <Section title="Teammates">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Who</th><th scope="col">On</th><th scope="col">Adapter</th><th scope="col">Models</th><th scope="col">Default</th><th scope="col">Parallel</th><th scope="col">Flags</th></tr></thead>
            <tbody>
              {teammates.map(t => (
                <tr key={t.id}>
                  <th scope="row">{t.name} <span className="muted small">{t.id}</span></th>
                  <td>{t.enabled ? 'yes' : 'no'}</td>
                  <td>{t.adapter}</td>
                  <td>{t.models.join(', ')}</td>
                  <td>{t.default_model} · {t.default_effort}</td>
                  <td>{t.max_parallel}</td>
                  <td className="mono small">{[...(t.permission_args ?? []), ...(t.args ?? [])].join(' ') || <span className="muted">defaults</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="Box">
        <dl className="kv">
          {Object.entries(rest).filter(([k]) => k !== 'projects').map(([k, v]) => (
            <div key={k} className="kv-row"><dt className="mono">{k}</dt><dd className="mono small">{fmt(v)}</dd></div>
          ))}
        </dl>
        <p className="muted small">To change any of this, edit <code>hq.settings.json</code> in the box's folder (or the file <code>HQ_SETTINGS</code> points to) and restart the box. <code>config/hq.settings.example.json</code> explains every setting.</p>
      </Section>
    </div>
  );
}

// Backups of hq.db: the last one, the copies on disk, a button for one now, and how to
// restore in one line (the full steps are in docs/SETUP.md on the box).
function Backups() {
  const { toast } = useUi();
  const [view, setView] = useState<BackupsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);  // pressed Back up now; the answer comes as an event
  const load = useCallback(() => api.backups().then(v => { setView(v); setError(null); }, err => setError(errorText(err))), []);
  useEffect(() => { void load(); }, [load]);
  useEvents(ev => {
    if (!ev.type.startsWith('backup.')) return;
    void load();
    if (!asked) return;
    setAsked(false);
    // Alarms toast by themselves (and stay); a good backup is said here, since it's an info event.
    if (ev.type === 'backup.done') toast(ev.summary || 'Backed up', 'good');
  });
  const now = async () => {
    setAsked(true);
    try { await api.control('backup'); toast('Backing up…', 'info', undefined, { key: 'backup' }); }
    catch (err) { setAsked(false); toast(errorText(err), 'bad'); }
  };
  const last = view?.backups[0];
  const failedLater = view?.failed_at && (!last || Date.parse(view.failed_at) > Date.parse(last.at));
  return (
    <Section title="Backups" right={view && <span className="muted small">{view.enabled ? `nightly at ${view.time}, keeps ${view.keep}` : 'nightly backup is off'}</span>}>
      {error && !view ? <p className="error-line small">{error} <button className="btn-link" onClick={() => void load()}>Try again</button></p>
        : !view ? <p className="muted small">Reading…</p> : (
          <>
            <p className="row wrap">
              <span>{last ? <>Last backup <b title={fullTime(last.at)}>{when(last.at)}</b> <span className="muted small">({bytes(last.bytes)})</span></> : <span className="muted">No backups yet.</span>}</span>
              <button className="btn btn-small push" onClick={now} disabled={asked} aria-busy={asked || undefined}>Back up now</button>
            </p>
            {failedLater && <p className="warn-text small" role="status">The last scheduled backup didn't work ({when(view.failed_at)}). It tries again within the hour.</p>}
            {view.backups.length > 0 && (
              <details className="backup-list">
                <summary className="small muted">{plural(view.backups.length, 'copy', 'copies')} in <span className="mono">{view.dir}</span></summary>
                <ul>{view.backups.map(b => <li key={b.name} className="small"><span className="mono">{b.name}</span> <span className="muted">· {bytes(b.bytes)} · {when(b.at)}</span></li>)}</ul>
              </details>
            )}
            <p className="muted small">To restore: stop the box, move <code>hq.db</code> (and its <code>-wal</code>/<code>-shm</code>) aside in the data folder, copy a backup in as <code>hq.db</code>, start the box. The exact commands are in <code>docs/SETUP.md</code> under backups.</p>
          </>
        )}
    </Section>
  );
}

function fmt(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
