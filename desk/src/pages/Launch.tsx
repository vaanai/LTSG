// Launch: start a teammate directly with every setting chosen. Nothing hidden
// behind "auto": what you see in "Will run as" is what the box pins.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import { EFFORTS, type TeammateConfig } from '../api/types';
import { ErrorLine, Loading } from '../components/bits';
import { useLive } from '../live/store';
import { useUi } from '../lib/ui';

export function Launch() {
  const { projects, settings } = useLive();
  const { toast } = useUi();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const teammates = useMemo<TeammateConfig[]>(() => {
    const t = settings?.settings.teammates ?? [];
    return [...t].sort((a, b) => Number(b.enabled) - Number(a.enabled));
  }, [settings]);

  const [project, setProject] = useState(params.get('project') ?? '');
  const [teammateId, setTeammateId] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('high');
  const [attempts, setAttempts] = useState(1);
  const [review, setReview] = useState(false);
  const [kind, setKind] = useState<'change' | 'research'>('change');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sensible starting values once settings and projects arrive.
  useEffect(() => {
    if (!project && projects.length) setProject(projects[0].id);
  }, [projects, project]);
  useEffect(() => {
    if (!teammateId && teammates.length) pickTeammate(teammates[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teammates]);

  const teammate = teammates.find(t => t.id === teammateId);

  function pickTeammate(t: TeammateConfig) {
    setTeammateId(t.id);
    setModel(t.default_model || t.models[0] || '');
    setEffort(t.default_effort || 'high');
  }

  if (!settings) return <Loading what="Reading the team" />;
  if (!teammates.length) return <ErrorLine error="No teammates in settings." />;

  const projectName = projects.find(p => p.id === project)?.name ?? project;
  const ready = project && teammateId && model && effort && title.trim();

  const start = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { item } = await api.launch({
        project_id: project, teammate: teammateId, model, effort,
        title: title.trim(), body: body.trim(),
        attempts: attempts > 1 ? attempts : undefined,
        review: review || undefined,
        kind,
      });
      toast(`Started #${item.id}`, 'good');
      navigate(`/items/${item.id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="launch">
      <h1>Launch</h1>
      <p className="muted">Start someone directly, with every setting chosen. For anything you'd rather the planner shape, use the command bar.</p>
      <form className="panel launch-form" onSubmit={e => { e.preventDefault(); start(); }}>
        <label className="field">
          <span>What</span>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="find why PM's scorer double-counts Fridays" required autoFocus />
        </label>
        <label className="field">
          <span>More context <span className="muted">(optional)</span></span>
          <textarea rows={4} value={body} onChange={e => setBody(e.target.value)} placeholder="Anything they should know. Point at files rather than pasting them." />
        </label>

        <div className="field-row">
          <label className="field">
            <span>Project</span>
            <select value={project} onChange={e => setProject(e.target.value)}>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <fieldset className="field">
            <legend>Kind</legend>
            <div className="seg">
              {(['change', 'research'] as const).map(k => (
                <button type="button" key={k} className={kind === k ? 'on' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>{k}</button>
              ))}
            </div>
          </fieldset>
        </div>

        <fieldset className="field">
          <legend>Who</legend>
          <div className="teammate-pick">
            {teammates.map(t => (
              <button
                type="button"
                key={t.id}
                className={`teammate-opt${t.id === teammateId ? ' on' : ''}${t.enabled ? '' : ' off'}`}
                aria-pressed={t.id === teammateId}
                onClick={() => pickTeammate(t)}
                title={t.good_at}
              >
                <b>{t.name}</b>
                <span className="small muted">{t.enabled ? t.good_at : 'Not enabled in settings'}</span>
              </button>
            ))}
          </div>
        </fieldset>

        <div className="field-row">
          <label className="field">
            <span>Model</span>
            <select value={model} onChange={e => setModel(e.target.value)}>
              {(teammate?.models ?? []).map(m => <option key={m} value={m}>{m}{m === teammate?.default_model ? ' (default)' : ''}</option>)}
            </select>
          </label>
          <fieldset className="field">
            <legend>Effort</legend>
            <div className="seg">
              {EFFORTS.map(e => (
                <button type="button" key={e} className={effort === e ? 'on' : ''} aria-pressed={effort === e} onClick={() => setEffort(e)}>{e}</button>
              ))}
            </div>
          </fieldset>
        </div>

        <div className="field-row">
          <fieldset className="field">
            <legend>Attempts (best of)</legend>
            <div className="seg">
              {[1, 2, 3].map(n => (
                <button type="button" key={n} className={attempts === n ? 'on' : ''} aria-pressed={attempts === n} onClick={() => setAttempts(n)}>{n}</button>
              ))}
            </div>
          </fieldset>
          <label className="field toggle">
            <input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} />
            <span>Force a review <span className="muted small">(otherwise the teammate decides)</span></span>
          </label>
        </div>

        {teammate && !teammate.enabled && (
          <p className="warn-text small">{teammate.name} isn't enabled in settings; the box may refuse to start it.</p>
        )}

        <div className="will-run">
          <span className="muted">Will run as:</span>{' '}
          <b>{teammate?.name ?? '—'}</b> · <b>{model || '—'}</b> · <b>{effort}</b>
          {attempts > 1 && <> · best of {attempts}</>}
          {review && <> · with review</>}
          {' '}<span className="muted">on {projectName || '—'} ({kind})</span>
        </div>

        {error && <ErrorLine error={error} />}
        <div className="row">
          <button className="btn btn-primary btn-wide" disabled={!ready || busy}>{busy ? 'Starting…' : 'Start'}</button>
        </div>
      </form>
    </div>
  );
}
