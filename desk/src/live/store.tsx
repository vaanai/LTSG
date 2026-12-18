// The desk's live state. One EventSource on /api/stream feeds everything:
// any event refetches the board (debounced) and is handed to listeners, so an
// open item page can refresh itself when an event names its item.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorText } from '../api/client';
import type { Board, HqEvent, Project, SettingsView } from '../api/types';

type Listener = (ev: HqEvent) => void;
export type StreamState = 'connecting' | 'live' | 'reconnecting';

interface LiveValue {
  board: Board | null;
  boardError: string | null;
  stream: StreamState;
  recent: HqEvent[];                 // newest first, last ~200 seen live
  projects: Project[];
  settings: SettingsView | null;
  refreshBoard: () => void;
  refreshProjects: () => Promise<void>;
  setBoard: (fn: (b: Board) => Board) => void;  // optimistic tweaks
  subscribe: (fn: Listener) => () => void;
}

const LiveContext = createContext<LiveValue | null>(null);

export function useLive(): LiveValue {
  const v = useContext(LiveContext);
  if (!v) throw new Error('useLive outside LiveProvider');
  return v;
}

// Call fn for every live event (fn may change between renders).
export function useEvents(fn: Listener): void {
  const { subscribe } = useLive();
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => subscribe(ev => ref.current(ev)), [subscribe]);
}

const BOARD_DEBOUNCE_MS = 300;
const PRESENCE_MS = 60_000;

export function LiveProvider({ children }: { children: ReactNode }) {
  const [board, setBoardState] = useState<Board | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  const [recent, setRecent] = useState<HqEvent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const listeners = useRef(new Set<Listener>());
  const timer = useRef<number | undefined>(undefined);

  const loadBoard = useCallback(async () => {
    try {
      const b = await api.board();
      setBoardState(b);
      setBoardError(null);
    } catch (err) {
      setBoardError(errorText(err));
    }
  }, []);

  const refreshBoard = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(loadBoard, BOARD_DEBOUNCE_MS);
  }, [loadBoard]);

  const refreshProjects = useCallback(async () => {
    try { setProjects((await api.projects()).projects); } catch { /* shown elsewhere */ }
  }, []);

  const subscribe = useCallback((fn: Listener) => {
    listeners.current.add(fn);
    return () => { listeners.current.delete(fn); };
  }, []);

  const setBoard = useCallback((fn: (b: Board) => Board) => {
    setBoardState(b => (b ? fn(b) : b));
  }, []);

  // First load.
  useEffect(() => {
    loadBoard();
    refreshProjects();
    api.settings().then(setSettings).catch(() => {});
  }, [loadBoard, refreshProjects]);

  // The stream. The browser reconnects by itself (sending Last-Event-ID); if it
  // gives up (closed), we open a new one with ?after_id after a backoff.
  useEffect(() => {
    let es: EventSource | null = null;
    let lastId = 0;
    let retry = 0;
    let retryTimer: number | undefined;
    let stopped = false;

    const open = () => {
      if (stopped) return;
      const url = lastId ? `/api/stream?after_id=${lastId}` : '/api/stream';
      es = new EventSource(url, { withCredentials: true });
      es.onopen = () => {
        retry = 0;
        setStream('live');
        loadBoard(); // catch up on anything that changed while we were away
      };
      es.addEventListener('hq', (msg: MessageEvent) => {
        let ev: HqEvent;
        try { ev = JSON.parse(msg.data); } catch { return; }
        if (typeof ev.id === 'number') lastId = Math.max(lastId, ev.id);
        setRecent(r => (r.some(x => x.id === ev.id) ? r : [ev, ...r].slice(0, 200)));
        if (ev.type.startsWith('project.')) refreshProjects();
        refreshBoard();
        for (const fn of listeners.current) {
          try { fn(ev); } catch (err) { console.error(err); }
        }
      });
      es.onerror = () => {
        if (!es) return;
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          setStream('reconnecting');
          const wait = Math.min(30_000, 1000 * 2 ** retry++);
          retryTimer = window.setTimeout(() => {
            api.me().then(open, open); // a 401 here sends us to /login
          }, wait);
        } else {
          setStream('reconnecting');
        }
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      es?.close();
    };
  }, [loadBoard, refreshBoard, refreshProjects]);

  // Presence: tell the box we're here every minute while the tab is visible.
  useEffect(() => {
    const ping = () => { if (document.visibilityState === 'visible') api.presence().catch(() => {}); };
    ping();
    const t = window.setInterval(ping, PRESENCE_MS);
    const onVis = () => {
      if (document.visibilityState === 'visible') { ping(); refreshBoard(); }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [refreshBoard]);

  const value = useMemo<LiveValue>(() => ({
    board, boardError, stream, recent, projects, settings,
    refreshBoard, refreshProjects, setBoard, subscribe,
  }), [board, boardError, stream, recent, projects, settings, refreshBoard, refreshProjects, setBoard, subscribe]);

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
