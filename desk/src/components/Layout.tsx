// The frame around every screen: header with the mark, counts and the stop
// switch; side-by-side nav on wide screens, a bottom tab bar on the phone; the
// command bar, help overlay, toasts and live notifications; `.` pauses.
import { useCallback, useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { api, errorText } from '../api/client';
import { useLive } from '../live/store';
import { money } from '../lib/format';
import { CMD_K, hasModifier, isTyping } from '../lib/keys';
import { getTheme, setTheme, type Theme } from '../lib/theme';
import { useUi } from '../lib/ui';
import { Kbd } from './bits';
import { CommandBar } from './CommandBar';
import { ErrorBoundary } from './ErrorBoundary';
import { Logo } from './Logo';
import { Notifier } from './Notifier';

// Pause everything / resume, with a small toast that can take it back.
export function usePauseToggle(): () => Promise<void> {
  const { board, refreshBoard, setBoard } = useLive();
  const { toast } = useUi();
  const paused = board?.paused;
  const run = useCallback(async (action: 'pause' | 'resume'): Promise<void> => {
    setBoard(b => ({ ...b, paused: action === 'pause' }));
    try {
      const r = await api.control(action);
      setBoard(b => ({ ...b, paused: r.paused }));
      if (r.paused) toast('Everything is paused. Nothing new starts; runs already going finish.', 'good', { label: 'Resume', run: () => { void run('resume'); } }, { key: 'pause' });
      else toast('Resumed. Work picks up where it left off.', 'good', { label: 'Pause again', run: () => { void run('pause'); } }, { key: 'pause' });
    } catch (err) {
      toast(errorText(err), 'bad');
    } finally {
      refreshBoard();
    }
  }, [refreshBoard, setBoard, toast]);
  return useCallback(() => (paused === undefined ? Promise.resolve() : run(paused ? 'resume' : 'pause')), [paused, run]);
}

export function Layout() {
  const { board, stream } = useLive();
  const { openCommand, helpOpen, setHelpOpen, toasts, dismissToast, modalOpen } = useUi();
  const [moreOpen, setMoreOpen] = useState(false);
  const loc = useLocation();
  const needs = board?.needs_you.length ?? 0;
  const togglePause = usePauseToggle();
  const onItem = loc.pathname.startsWith('/items/');

  // New screen, start at the top.
  useEffect(() => { window.scrollTo(0, 0); setMoreOpen(false); }, [loc.pathname]);

  // `.` pauses everything, or resumes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '.' || modalOpen || isTyping(e) || hasModifier(e) || e.defaultPrevented) return;
      e.preventDefault();
      void togglePause();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePause, modalOpen]);

  return (
    <div className="app">
      {/* Focus moves by script, so the link also works with the demo's #/ routes. */}
      <a href="#main" className="skip" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
      <header className="topbar">
        <NavLink to="/" className="brand" aria-label="LTSG home">
          <Logo size={26} />
          <span className="brand-name">LTSG</span>
        </NavLink>
        <nav className="topnav" aria-label="Main">
          <NavLink to="/" end>Home</NavLink>
          <NavLink to="/deck">Deck{needs > 0 && <span className="badge">{needs}</span>}</NavLink>
          <NavLink to="/launch">Launch</NavLink>
          <NavLink to="/projects">Projects</NavLink>
          <NavLink to="/team">Team</NavLink>
          <NavLink to="/runs">Runs</NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <div className="topbar-right">
          {board && (
            <span className="counts" aria-label="Company at a glance">
              <span title="Decisions waiting for you"><b className={needs ? 'accent' : ''}>{needs}</b> need you</span>
              <span title="Planning, running or checking"><b>{board.moving.length}</b> moving</span>
              {board.stuck.length > 0 && <span title="Stuck, failed or unverified"><b className="amber">{board.stuck.length}</b> stuck</span>}
              <span className="hide-narrow" title="Spend today">{money(board.meters.cost_today_usd)} today</span>
            </span>
          )}
          <span className={`live-dot live-${stream}`} title={stream === 'live' ? 'Live' : stream === 'connecting' ? 'Connecting…' : 'Reconnecting…'} aria-label={`Stream ${stream}`} />
          <button className="btn ask-btn hide-narrow" onClick={() => openCommand()} aria-label="Ask the company (Ctrl K)">
            Ask or start anything <Kbd>{CMD_K}</Kbd>
          </button>
          {board && (
            <button
              className={`btn ${board.paused ? 'btn-primary' : 'btn-stop'}`}
              onClick={() => { void togglePause(); }}
              title={board.paused ? 'Resume everything (.)' : 'Pause everything; protective jobs keep running (.)'}
            >{board.paused ? 'Resume' : 'Stop'}</button>
          )}
        </div>
      </header>

      <main id="main" className="main" tabIndex={-1} key={loc.pathname.split('/')[1]}>
        <ErrorBoundary key={loc.pathname} where={loc.pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>

      <button className={`fab${onItem ? ' fab-item' : ''}`} onClick={() => openCommand()} aria-label="Ask the company">
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
      </button>

      <nav className="tabbar" aria-label="Main">
        <NavLink to="/" end><TabIcon d="M4 11l8-6 8 6v8a1 1 0 0 1-1 1h-4v-5h-6v5H5a1 1 0 0 1-1-1z" />Home</NavLink>
        <NavLink to="/deck"><TabIcon d="M6 4h12v16H6zM9 8h6M9 12h6" />Deck{needs > 0 && <span className="badge">{needs}</span>}</NavLink>
        <NavLink to="/launch"><TabIcon d="M12 3c3 2 5 6 5 10l-2 3H9l-2-3c0-4 2-8 5-10zM10 19l2 2 2-2" />Launch</NavLink>
        <NavLink to="/projects"><TabIcon d="M4 6h6l2 2h8v10H4z" />Projects</NavLink>
        <button className={moreOpen ? 'active' : ''} onClick={() => setMoreOpen(o => !o)} aria-expanded={moreOpen}>
          <TabIcon d="M5 12h.01M12 12h.01M19 12h.01" />More
        </button>
      </nav>
      {moreOpen && (
        <div className="sheet-backdrop" onClick={() => setMoreOpen(false)}>
          <div className="sheet" role="menu" onClick={e => e.stopPropagation()}>
            <NavLink to="/since" onClick={() => setMoreOpen(false)}>Since you left</NavLink>
            <NavLink to="/team" onClick={() => setMoreOpen(false)}>Team</NavLink>
            <NavLink to="/runs" onClick={() => setMoreOpen(false)}>Runs</NavLink>
            <NavLink to="/settings" onClick={() => setMoreOpen(false)}>Settings</NavLink>
            <ThemeRow />
            <button onClick={() => { setMoreOpen(false); setHelpOpen(true); }}>Keyboard</button>
          </div>
        </div>
      )}

      <CommandBar />
      {helpOpen && <Help onClose={() => setHelpOpen(false)} />}
      <Notifier />

      <div className="toasts" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={`toast toast-${t.tone}`} role={t.tone === 'alarm' ? 'alert' : undefined}>
            {t.tone === 'alarm' && <span className="toast-mark" aria-hidden>!</span>}
            {t.href
              ? <Link className="toast-text" to={t.href} onClick={() => dismissToast(t.id)}>{t.text}</Link>
              : <span className="toast-text">{t.text}</span>}
            {t.action && <button className="btn-link" onClick={() => { t.action!.run(); dismissToast(t.id); }}>{t.action.label}</button>}
            <button className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>×</button>
          </div>
        ))}
      </div>
    </div>
  );
}

// Light → dark → match the device, one tap at a time (Settings has all three side by side).
function ThemeRow() {
  const [theme, set] = useState<Theme>(getTheme);
  const next: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };
  const label: Record<Theme, string> = { system: 'matches the device', light: 'light', dark: 'dark' };
  return (
    <button onClick={() => { const t = next[theme]; setTheme(t); set(t); }} aria-label={`Theme: ${label[theme]}. Tap to change.`}>
      Theme <span className="muted">· {label[theme]}</span>
    </button>
  );
}

function TabIcon({ d }: { d: string }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const KEYS: { title: string; keys: [string, string][] }[] = [
  {
    title: 'Everywhere',
    keys: [
      [`${CMD_K}  /`, 'Ask the company (command bar)'],
      ['g h', 'Home'], ['g d', 'Deck'], ['g b', 'Since you left'], ['g p', 'Projects'], ['g t', 'Team'],
      ['g l', 'Launch'], ['g r', 'Runs'], ['g s', 'Settings'],
      ['.', 'Pause everything / resume'],
      ['?', 'This help'],
    ],
  },
  {
    title: 'Home',
    keys: [
      ['j / k', 'Move down / up the rows'],
      ['space', 'Peek: last handoff, progress, reply'],
      ['o / enter', 'Open the item'],
      ['y  1–3', 'Answer the focused card'],
    ],
  },
  {
    title: 'Item',
    keys: [
      ['w', 'Take the wheel (open or copy the live session)'],
      ['u', 'Undo a merge (asks first)'],
      ['r', 'Reply or steer'],
    ],
  },
  {
    title: 'Deck',
    keys: [
      ['y', 'Answer with the default'], ['1–3', 'Pick that answer'], ['n', 'Not now (skip, stays open)'],
      ['j / k', 'Next / previous card'], ['x', 'Select for batch'], ['shift-y', 'Approve the selection with defaults'],
      ['o / enter', 'Open the item'],
    ],
  },
];

function Help({ onClose }: { onClose: () => void }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Keyboard" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="panel help">
        <div className="row"><h2>Keys</h2><button className="icon-btn push" onClick={onClose} aria-label="Close">×</button></div>
        {KEYS.map(g => (
          <section key={g.title} className="help-group">
            <h3>{g.title}</h3>
            <dl>
              {g.keys.map(([k, v]) => <div key={k}><dt><Kbd>{k}</Kbd></dt><dd>{v}</dd></div>)}
            </dl>
          </section>
        ))}
        <p className="muted small">Keys never fire while you're typing. On the phone: swipe a deck card right for its default, left for not now; tap a row's ▸ to peek.</p>
      </div>
    </div>
  );
}
