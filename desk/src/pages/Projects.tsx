// Projects: the list with what's going on in each, and a detail page where the
// brief, notes, checks, merge mode and pause can be changed in place.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { ItemSummary, Project } from '../api/types';
import { Empty, ErrorLine, Loading, Section } from '../components/bits';
import { ItemChip } from '../components/ItemChip';
import { useEvents, useLive } from '../live/store';
import { useDebounced } from '../lib/debounce';
import { isProgress, progressLine } from '../lib/events';
import { when } from '../lib/format';
import { useNow } from '../lib/useNow';
import { useUi } from '../lib/ui';

export function Projects() {
  const { projects, projectsLoaded, projectsError, refreshProjects, board } = useLive();
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(params.get('new') === '1');

  const counts = useMemo(() => {
    const c: Record<string, { moving: number; waiting: number; stuck: number; done: number; needs: number }> = {};
    const bump = (id: string, k: 'moving' | 'waiting' | 'stuck' | 'done' | 'needs') => {
      c[id] ??= { moving: 0, waiting: 0, stuck: 0, done: 0, needs: 0 };
      c[id][k]++;
    };
    board?.moving.forEach(i => bump(i.project_id, 'moving'));
    board?.waiting.forEach(i => bump(i.project_id, 'waiting'));
    board?.stuck.forEach(i => bump(i.project_id, 'stuck'));
    board?.done_today.forEach(i => bump(i.project_id, 'done'));
    board?.needs_you.forEach(d => d.project_id && bump(d.project_id, 'needs'));
    return c;
  }, [board]);

  return (
    <div className="projects">
      <div className="row">
        <h1>Projects</h1>
        <button className="btn push" onClick={() => setCreating(c => !c)} aria-expanded={creating}>{creating ? 'Close' : 'New project'}</button>
      </div>
      {creating && <NewProject onDone={() => setCreating(false)} />}
      {projectsError && <ErrorLine error={projectsError} retry={refreshProjects} />}
      {!projectsLoaded ? <Loading /> : projects.length === 0 ? <Empty>No projects yet. Add one above, or say “new project: …” in the command bar.</Empty> : (
        <div className="project-list">
          {projects.map(p => {
            const n = counts[p.id];
            return (
              <Link key={p.id} to={`/projects/${p.id}`} className="project-card">
                <div className="row">
                  <h2>{p.name}</h2>
                  {p.paused ? <span className="tag tag-amber">paused</span> : null}
                  <span className="tag">{p.merge === 'auto' ? 'merges on green' : 'you merge'}</span>
                </div>
                <p className="muted small brief-preview">{p.brief || 'No brief yet.'}</p>
                <div className="project-counts small">
                  {n?.needs ? <span className="accent">{n.needs} need you</span> : null}
                  <span>{n?.moving ?? 0} moving</span>
                  <span>{n?.waiting ?? 0} waiting</span>
                  {n?.stuck ? <span className="amber">{n.stuck} stuck</span> : null}
                  <span>{n?.done ?? 0} done today</span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function NewProject({ onDone, intro = true }: { onDone: () => void; intro?: boolean }) {
  const { refreshProjects } = useLive();
  const { toast } = useUi();
  const navigate = useNavigate();
  const [f, setF] = useState({ id: '', name: '', repo_path: '', brief: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF(x => ({ ...x, [k]: e.target.value }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { project } = await api.createProject({
        id: f.id.trim(), name: f.name.trim(), repo_path: f.repo_path.trim() || null, brief: f.brief.trim(),
      });
      await refreshProjects();
      toast(`Project ${project.name} is on the board`, 'good');
      onDone();
      navigate(`/projects/${project.id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel new-project" onSubmit={e => { e.preventDefault(); submit(); }}>
      {intro && <p className="muted small">Or just say “new project: …” in the command bar and let the planner set it up.</p>}
      <div className="field-row">
        <label className="field">
          <span>Name</span>
          <input value={f.name} placeholder="Voice notes" onChange={e => { const name = e.target.value; setF(x => ({ ...x, name, id: x.id && x.id !== slug(x.name) ? x.id : slug(name) })); }} required />
        </label>
        <label className="field">
          <span>Short id</span>
          <input value={f.id} onChange={set('id')} pattern="[a-z0-9][a-z0-9_-]{0,39}" required title="lowercase letters, digits, - or _" />
        </label>
      </div>
      <label className="field">
        <span>Repo path on the box <span className="muted">(blank for non-code work)</span></span>
        <input value={f.repo_path} onChange={set('repo_path')} placeholder="/srv/hq/repos/voice-notes" />
      </label>
      <label className="field">
        <span>Brief: what you want from it, in your words</span>
        <textarea rows={3} value={f.brief} onChange={set('brief')} placeholder="Turn my voice memos into a weekly plan I actually read. Small, calm, no accounts." />
      </label>
      {error && <ErrorLine error={error} />}
      <button className="btn btn-primary" disabled={busy || !f.name.trim() || !f.id.trim()} aria-busy={busy || undefined}>{busy ? 'Creating' : 'Create'}</button>
    </form>
  );
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export function ProjectDetail() {
  const { id = '' } = useParams();
  const { projects, projectsLoaded, refreshProjects } = useLive();
  const project = projects.find(p => p.id === id);
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();

  const loadItems = async () => {
    try { setItems((await api.items({ project_id: id, limit: 200 })).items); setError(null); } catch (err) { setError(errorText(err)); }
  };
  useEffect(() => { setItems(null); loadItems(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [id]);
  const reload = useDebounced(loadItems, 500);
  useEvents(ev => {
    if (ev.project_id !== id) return;
    if (isProgress(ev)) {
      // Only the latest line changed: patch it, no refetch.
      if (ev.item_id) setItems(list => list?.map(i => (i.id === ev.item_id ? { ...i, latest_line: progressLine(ev) } : i)) ?? list);
      return;
    }
    reload();
  });

  if (!project) return projectsLoaded ? <ErrorLine error={`No project "${id}"`} retry={refreshProjects} /> : <Loading />;

  const open = (items ?? []).filter(i => !['done', 'cancelled', 'undone'].includes(i.state));
  const closed = (items ?? []).filter(i => ['done', 'cancelled', 'undone'].includes(i.state));

  return (
    <div className="project-detail">
      <nav className="crumbs"><Link to="/projects">Projects</Link> / <span>{project.name}</span></nav>
      <div className="row">
        <h1>{project.name}</h1>
        <Link className="btn push" to={`/launch?project=${project.id}`}>Launch here</Link>
      </div>
      <div className="item-grid">
        <div className="item-main">
          <TextSetting project={project} field="brief" title="Brief" hint="What you want from this project, in your words. The planner reads it." onSaved={refreshProjects} />
          <TextSetting project={project} field="notes" title="Notes" hint="Short living memory the team keeps up to date." onSaved={refreshProjects} />
          <Section title="Open" count={open.length}>
            {error ? <ErrorLine error={error} retry={loadItems} /> : items === null ? <Loading /> : open.length === 0 ? <Empty>Nothing open.</Empty> : (
              <div className="chips">{open.map(i => <ItemChip key={i.id} item={i} now={now} />)}</div>
            )}
          </Section>
          {closed.length > 0 && (
            <Section title="Finished" count={closed.length}>
              <ul className="done-list">
                {closed.slice(0, 40).map(i => (
                  <li key={i.id}><Link to={`/items/${i.id}`}><span className="muted">#{i.id}</span> {i.title}</Link> <span className="muted small">{i.state} · {when(i.updated_at, now)}</span></li>
                ))}
              </ul>
            </Section>
          )}
        </div>
        <aside className="item-side">
          <ProjectSwitches project={project} onSaved={refreshProjects} />
          <ChecksSetting project={project} onSaved={refreshProjects} />
          <RepoSetting project={project} onSaved={refreshProjects} />
          <p className="muted small">Updated {when(project.updated_at, now)}</p>
        </aside>
      </div>
    </div>
  );
}

function useSave(id: string, onSaved: () => void) {
  const { toast } = useUi();
  return async (patch: Partial<Project>, msg = 'Saved') => {
    try { await api.updateProject(id, patch); toast(msg, 'good'); onSaved(); return true; } catch (err) { toast(errorText(err), 'bad'); return false; }
  };
}

function TextSetting({ project, field, title, hint, onSaved }: {
  project: Project; field: 'brief' | 'notes'; title: string; hint: string; onSaved: () => void;
}) {
  const [value, setValue] = useState(project[field]);
  const [busy, setBusy] = useState(false);
  const save = useSave(project.id, onSaved);
  useEffect(() => setValue(project[field]), [project, field]);
  const dirty = value !== project[field];
  return (
    <Section title={title}>
      <textarea
        className="setting-text"
        rows={field === 'brief' ? 4 : 6}
        value={value}
        onChange={e => setValue(e.target.value)}
        aria-label={title}
        placeholder={hint}
      />
      {dirty && (
        <div className="row">
          <button className="btn btn-primary btn-small" disabled={busy} aria-busy={busy || undefined} onClick={async () => { setBusy(true); await save({ [field]: value }, `${title} saved`); setBusy(false); }}>Save</button>
          <button className="btn btn-quiet btn-small" onClick={() => setValue(project[field])}>Revert</button>
        </div>
      )}
    </Section>
  );
}

function ProjectSwitches({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const save = useSave(project.id, onSaved);
  return (
    <Section title="How it runs">
      <div className="field">
        <span className="small muted">Merging</span>
        <div className="seg">
          <button className={project.merge === 'owner' ? 'on' : ''} aria-pressed={project.merge === 'owner'} onClick={() => save({ merge: 'owner' }, 'You merge this project')}>I merge</button>
          <button className={project.merge === 'auto' ? 'on' : ''} aria-pressed={project.merge === 'auto'} onClick={() => save({ merge: 'auto' }, 'The box merges after green checks')}>Merge on green</button>
        </div>
      </div>
      <div className="field">
        <span className="small muted">Work</span>
        <div className="seg">
          <button className={!project.paused ? 'on' : ''} aria-pressed={!project.paused} onClick={() => save({ paused: 0 }, `${project.name} running`)}>Running</button>
          <button className={project.paused ? 'on' : ''} aria-pressed={!!project.paused} onClick={() => save({ paused: 1 }, `${project.name} paused`)}>Paused</button>
        </div>
      </div>
    </Section>
  );
}

function ChecksSetting({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const [text, setText] = useState(project.checks.join('\n'));
  const save = useSave(project.id, onSaved);
  useEffect(() => setText(project.checks.join('\n')), [project]);
  const next = text.split('\n').map(s => s.trim()).filter(Boolean);
  const dirty = next.join('\n') !== project.checks.join('\n');
  return (
    <Section title="Checks">
      <p className="muted small">Shell commands that must pass before a merge, one per line. Builders can't edit them.</p>
      <textarea className="setting-text mono" rows={Math.max(3, next.length + 1)} value={text} onChange={e => setText(e.target.value)} aria-label="Checks" />
      {dirty && <button className="btn btn-primary btn-small" onClick={() => save({ checks: next }, 'Checks saved')}>Save checks</button>}
    </Section>
  );
}

function RepoSetting({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const init = { repo_path: project.repo_path ?? '', remote: project.remote ?? '', default_branch: project.default_branch };
  const [f, setF] = useState(init);
  const save = useSave(project.id, onSaved);
  useEffect(() => setF({ repo_path: project.repo_path ?? '', remote: project.remote ?? '', default_branch: project.default_branch }), [project]);
  const dirty = f.repo_path !== init.repo_path || f.remote !== init.remote || f.default_branch !== init.default_branch;
  const field = (k: keyof typeof f, label: string, placeholder: string) => (
    <label className="field">
      <span>{label}</span>
      <input className="mono" value={f[k]} placeholder={placeholder} onChange={e => setF(x => ({ ...x, [k]: e.target.value }))} />
    </label>
  );
  return (
    <Section title="Repo">
      {field('repo_path', 'Path on the box', 'blank for non-code work')}
      {field('remote', 'Remote to push to', 'origin')}
      {field('default_branch', 'Default branch', 'main')}
      {dirty && (
        <div className="row">
          <button className="btn btn-primary btn-small" onClick={() => save({ repo_path: f.repo_path.trim() || null, remote: f.remote.trim() || null, default_branch: f.default_branch.trim() || 'main' }, 'Repo saved')}>Save</button>
          <button className="btn btn-quiet btn-small" onClick={() => setF(init)}>Revert</button>
        </div>
      )}
    </Section>
  );
}
