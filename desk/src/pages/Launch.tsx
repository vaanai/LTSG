// Launch: start a teammate directly with every setting chosen. Nothing hidden
// behind "auto": what you see in "Will run as" is what the box pins. The last
// teammate/model/effort used on each project comes back next time.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import { EFFORTS, type Project, type TeammateConfig } from '../api/types';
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
  const [fromMemory, setFromMemory] = useState(false);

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
  // Each project remembers who ran last, on what model and effort.
  useEffect(() => {
    if (!teammates.length) return;
    const mem = project ? recall(project) : null;
    const t = mem && teammates.find(x => x.id === mem.teammate);
    if (mem && t) {
      setTeammateId(t.id);
      setModel(t.models.includes(mem.model) ? mem.model : (t.default_model || t.models[0] || ''));
      setEffort(mem.effort || t.default_effort || 'high');
      setFromMemory(true);
      return;
    }
    setFromMemory(false);
    if (!teammateId) pickTeammate(teammates.find(x => x.enabled) ?? teammates[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teammates, project]);

  const teammate = teammates.find(t => t.id === teammateId);

  function pickTeammate(t: TeammateConfig) {
    setTeammateId(t.id);
    setModel(t.default_model || t.models[0] || '');
    setEffort(t.default_effort || 'high');
    setFromMemory(false);
  }

  if (!settings) return <Loading what="Reading the team" />;
  if (!teammates.length) {
    return (
      <div className="launch">
        <h1>Launch</h1>
        <p className="muted">There's no one on the team yet. Teammates are set up in the box's settings file; <Link to="/settings">Settings</Link> shows what's there.</p>
      </div>
    );
  }

  const projectObj = projects.find(p => p.id === project);
  const projectName = projectObj?.name ?? project;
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
      remember(project, { teammate: teammateId, model, effort });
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
          {fromMemory && <span className="muted small"> · last used on {projectName}</span>}
        </div>

        {teammate && <ContextNote teammate={teammate} project={projectObj} review={review} />}

        {error && <ErrorLine error={error} />}
        <div className="row">
          <button className="btn btn-primary btn-wide" disabled={!ready || busy} aria-busy={busy || undefined}>{busy ? 'Starting' : 'Start'}</button>
        </div>
      </form>
    </div>
  );
}

// What isn't a knob here and why: the rest comes from the teammate's settings
// on the box and the project's checks. Plain words, folded away by default.
function ContextNote({ teammate: t, project, review }: { teammate: TeammateConfig; project?: Project; review: boolean }) {
  const flags = [...(t.permission_args ?? []), ...(t.args ?? [])];
  return (
    <details className="context-note">
      <summary>Context <span className="muted small">what else this run gets</span></summary>
      <ul className="small">
        <li>
          <b>Model and effort are pinned</b> as shown above, so an unattended run can't quietly fall back to a weaker default.
          Every run reports what actually loaded; anything weaker shows red on the item.
        </li>
        <li>
          <b>Context window, tools and permissions</b> come from {t.name}'s setup on the box
          {flags.length > 0
            ? <>: <code>{flags.join(' ')}</code>.</>
            : <>: its normal defaults.</>}
          {t.adapter === 'pull' && <> {t.name} picks work up when it checks in, rather than starting right away.</>}
        </li>
        <li>
          <b>Project context:</b> the brief, the team's notes and recent lessons for {project?.name ?? 'the project'} go in with your words; point at files rather than pasting them.
        </li>
        <li>
          <b>Checks</b> run before anything merges
          {project && project.checks.length > 0 ? <>: <code>{project.checks.join(' · ')}</code>.</> : <> (this project has none set; add them on its page).</>}
        </li>
        <li>
          <b>Review:</b> {review
            ? 'forced on for this run.'
            : 'the teammate decides; work touching money or text from outside always gets one.'}
        </li>
      </ul>
    </details>
  );
}

interface LaunchMemory { teammate: string; model: string; effort: string }
const MEM_KEY = (project: string) => `ltsg.launch.${project}`;

function recall(project: string): LaunchMemory | null {
  try {
    const v = JSON.parse(localStorage.getItem(MEM_KEY(project)) ?? 'null');
    return v && typeof v.teammate === 'string' && typeof v.model === 'string' ? v : null;
  } catch { return null; }
}

function remember(project: string, m: LaunchMemory): void {
  try { localStorage.setItem(MEM_KEY(project), JSON.stringify(m)); } catch { /* private mode: fine */ }
}
