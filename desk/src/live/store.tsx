// The desk's live state. One EventSource on /api/stream feeds everything.
// A progress line patches the board in place (it only changes the latest line,
// so no refetch); anything else refetches the board, debounced and with a
// ceiling so a burst can't starve it. Every event is handed to listeners, so an
// open item page can refresh itself when an event names its item.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorText } from '../api/client';
import type { Board, HqEvent, ItemSummary, Project, SettingsView } from '../api/types';
import { foldFlags, isProgress, progressLine, type ItemFlags } from '../lib/events';

type Listener = (ev: HqEvent) => void;
export type StreamState = 'connecting' | 'live' | 'reconnecting';

interface LiveValue {
  board: Board | null;
  boardError: string | null;
  stream: StreamState;
  recent: HqEvent[];                 // newest first, last ~200 seen live
  projects: Project[];
  projectsLoaded: boolean;           // false until the first answer (so "no projects" isn't a flash)
  projectsError: string | null;
  settings: SettingsView | null;
  flags: Record<number, ItemFlags>;  // per item: edits its own checks, checks held for the runner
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
const BOARD_MAX_WAIT_MS = 2_000;     // a steady trickle of events still refreshes at least this often
const PROGRESS_REFRESH_MS = 15_000;  // progress alone refreshes the board lazily (running_for, meters)
const PRESENCE_MS = 60_000;

// Put a progress line on whichever lane holds the item, without a fetch.
function patchLine(b: Board, itemId: number, line: string): Board {
  const fix = (list: ItemSummary[]) => {
    const i = list.findIndex(x => x.id === itemId);
    if (i === -1 || list[i].latest_line === line) return list;
    const next = list.slice();
    next[i] = { ...list[i], latest_line: line };
    return next;
  };
  const moving = fix(b.moving), waiting = fix(b.waiting), stuck = fix(b.stuck);
  return moving === b.moving && waiting === b.waiting && stuck === b.stuck ? b : { ...b, moving, waiting, stuck };
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const [board, setBoardState] = useState<Board | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  const [recent, setRecent] = useState<HqEvent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [flags, setFlags] = useState<Record<number, ItemFlags>>({});
  const listeners = useRef(new Set<Listener>());
  const timer = useRef<number | undefined>(undefined);
  const firstAsk = useRef(0);
  const lazyTimer = useRef<number | undefined>(undefined);
  const inFlight = useRef<Promise<void> | null>(null);
  const again = useRef(false);

  // One fetch at a time; a call during a fetch runs once more after it.
  const loadBoard = useCallback(async () => {
    if (inFlight.current) { again.current = true; return inFlight.current; }
    const run = (async () => {
      do {
        again.current = false;
        try {
          const b = await api.board();
          setBoardState(b);
          setBoardError(null);
        } catch (err) {
          setBoardError(errorText(err));
        }
      } while (again.current);
    })();
    inFlight.current = run;
    try { await run; } finally { inFlight.current = null; }
  }, []);

  const refreshBoard = useCallback(() => {
    const now = Date.now();
    if (!firstAsk.current) firstAsk.current = now;
    window.clearTimeout(timer.current);
    window.clearTimeout(lazyTimer.current);
    lazyTimer.current = undefined; // the full refresh covers it
    const wait = Math.max(0, Math.min(BOARD_DEBOUNCE_MS, firstAsk.current + BOARD_MAX_WAIT_MS - now));
    timer.current = window.setTimeout(() => { firstAsk.current = 0; loadBoard(); }, wait);
  }, [loadBoard]);

  const refreshLazily = useCallback(() => {
    if (lazyTimer.current) return;
    lazyTimer.current = window.setTimeout(() => { lazyTimer.current = undefined; loadBoard(); }, PROGRESS_REFRESH_MS);
  }, [loadBoard]);

  const refreshProjects = useCallback(async () => {
    try {
      setProjects((await api.projects()).projects);
      setProjectsError(null);
    } catch (err) {
      setProjectsError(errorText(err));
    } finally {
      setProjectsLoaded(true);
    }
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
    // The flags the board doesn't carry, read once from recent history (oldest first);
    // the stream keeps them current after that.
    api.events({ limit: 1000 }).then(({ events }) => {
      setFlags(cur => {
        let f: Record<number, ItemFlags> = {};
        for (const ev of [...events].sort((a, b) => a.id - b.id)) f = foldFlags(f, ev);
        return { ...f, ...cur };
      });
    }).catch(() => {});
    return () => { window.clearTimeout(timer.current); window.clearTimeout(lazyTimer.current); };
  }, [loadBoard, refreshProjects]);

  // The stream. The browser reconnects by itself (sending Last-Event-ID); if it
  // gives up (closed), we open a new one with ?after_id after a backoff, or at
  // once when the network comes back or the tab is shown again.
  useEffect(() => {
    let es: EventSource | null = null;
    let lastId = 0;
    let retry = 0;
    let retryTimer: number | undefined;
    let stopped = false;

    const handle = (ev: HqEvent) => {
      if (typeof ev.id === 'number') {
        if (ev.id <= lastId) return; // already seen (replay overlap)
        lastId = ev.id;
      }
      setRecent(r => [ev, ...r].slice(0, 200));
      setFlags(f => foldFlags(f, ev));
      if (isProgress(ev)) {
        if (ev.item_id) setBoardState(b => (b ? patchLine(b, ev.item_id!, progressLine(ev)) : b));
        refreshLazily();
      } else {
        if (ev.type.startsWith('project.')) refreshProjects();
        refreshBoard();
      }
      for (const fn of listeners.current) {
        try { fn(ev); } catch (err) { console.error(err); }
      }
    };

    const open = () => {
      if (stopped) return;
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      es?.close();
      const url = lastId ? `/api/stream?after_id=${lastId}` : '/api/stream';
      const src = new EventSource(url, { withCredentials: true });
      es = src;
      src.onopen = () => {
        retry = 0;
        setStream('live');
        loadBoard(); // catch up on anything that changed while we were away
      };
      src.addEventListener('hq', (msg: MessageEvent) => {
        let ev: HqEvent;
        try { ev = JSON.parse(msg.data); } catch { return; }
        handle(ev);
      });
      src.onerror = () => {
        if (es !== src) return;
        setStream('reconnecting');
        if (src.readyState === EventSource.CLOSED) {
          src.close();
          const wait = Math.min(30_000, 1000 * 2 ** retry++);
          retryTimer = window.setTimeout(() => {
            api.me().then(open, open); // a 401 here sends us to /login
          }, wait);
        }
      };
    };

    // Coming back online or to the tab: don't wait out the backoff.
    const kick = () => {
      if (stopped || document.visibilityState !== 'visible') return;
      if (!es || es.readyState === EventSource.CLOSED) { retry = 0; open(); }
    };
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', kick);

    open();
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.removeEventListener('online', kick);
      document.removeEventListener('visibilitychange', kick);
      es?.close();
    };
  }, [loadBoard, refreshBoard, refreshLazily, refreshProjects]);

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
    board, boardError, stream, recent, projects, projectsLoaded, projectsError, settings, flags,
    refreshBoard, refreshProjects, setBoard, subscribe,
  }), [board, boardError, stream, recent, projects, projectsLoaded, projectsError, settings, flags, refreshBoard, refreshProjects, setBoard, subscribe]);

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
