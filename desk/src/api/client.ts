// One small client for the HQ box. JSON in, JSON out, cookie auth.
// A 401 anywhere sends the desk to /login (remembering where it was).
import type {
  BackupsView, Board, BatchAnswerResult, ControlAction, ControlResult, Decision, HqEvent, Item, ItemAction,
  ItemDetail, ItemSummary, LaunchOpts, LoginResult, Me, Project, Run, SettingsView, SinceView, TeamView,
} from './types';
import { appHref, currentPath } from '../lib/href';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function goToLogin(): void {
  const here = currentPath();
  if (here.startsWith('/login')) return;
  location.assign(appHref(`/login?next=${encodeURIComponent(here)}`));
}

async function request<T>(method: string, path: string, body?: unknown, opts: { text?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'include',
      headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach the box. Is it running?");
  }
  if (res.status === 401 && path !== '/api/login') {
    goToLogin();
    throw new ApiError(401, 'Signed out');
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      if (j && typeof j.error === 'string') message = j.error;
    } catch { /* not JSON */ }
    throw new ApiError(res.status, message);
  }
  if (opts.text) return (await res.text()) as T;
  return (await res.json()) as T;
}

const get = <T,>(p: string) => request<T>('GET', p);
const post = <T,>(p: string, b: unknown = {}) => request<T>('POST', p, b);
const patch = <T,>(p: string, b: unknown) => request<T>('PATCH', p, b);

function qs(params: Record<string, string | number | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
}

export const api = {
  login: (token: string) => post<LoginResult>('/api/login', { token }),
  logout: () => post<{ ok: boolean }>('/api/logout'),
  me: () => get<Me>('/api/me'),
  presence: () => post<{ ok: boolean }>('/api/presence'),
  board: () => get<Board>('/api/board'),
  ask: (text: string, project_id?: string) => post<{ item: Item }>('/api/ask', { text, project_id }),
  launch: (opts: LaunchOpts) => post<{ item: Item }>('/api/launch', opts),
  items: (f: { project_id?: string; state?: string; limit?: number } = {}) =>
    get<{ items: ItemSummary[] }>(`/api/items${qs(f)}`),
  item: (id: number) => get<ItemDetail>(`/api/items/${id}`),
  diff: (id: number) => get<{ patch: string }>(`/api/items/${id}/diff`),
  itemAction: (id: number, action: ItemAction, note?: string) =>
    post<{ item: Item }>(`/api/items/${id}/action`, note ? { action, note } : { action }),
  decisions: (status = 'open') => get<{ decisions: Decision[] }>(`/api/decisions${qs({ status })}`),
  answer: (id: number, key: string, note?: string) =>
    post<{ decision: Decision }>(`/api/decisions/${id}/answer`, note ? { key, note } : { key }),
  batch: (ids: number[], confirm_risky = false) =>
    post<BatchAnswerResult>('/api/decisions/batch', confirm_risky ? { ids, confirm_risky } : { ids }),
  projects: () => get<{ projects: Project[] }>('/api/projects'),
  createProject: (p: Partial<Project> & { id: string; name: string }) => post<{ project: Project }>('/api/projects', p),
  updateProject: (id: string, p: Partial<Project>) => patch<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}`, p),
  team: () => get<TeamView>('/api/team'),
  runs: (f: { limit?: number; teammate?: string; item_id?: number } = {}) => get<{ runs: Run[] }>(`/api/runs${qs(f)}`),
  run: (id: number) => get<{ run: Run }>(`/api/runs/${id}`),
  runLog: (id: number, tail = 400) => request<string>('GET', `/api/runs/${id}/log${qs({ tail })}`, undefined, { text: true }),
  since: (ts?: string) => get<SinceView>(`/api/since${qs({ ts })}`),
  control: (action: ControlAction) => post<ControlResult>('/api/control', { action }),
  events: (f: { after_id?: number; item_id?: number; limit?: number } = {}) => get<{ events: HqEvent[] }>(`/api/events${qs(f)}`),
  settings: () => get<SettingsView>('/api/settings'),
  backups: () => get<BackupsView>('/api/backups'),
};

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
