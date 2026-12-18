// Desk-wide UI state: the command bar, the help overlay, toasts, a small
// confirm dialog, and the global keyboard map (g-chords, ⌘K, /, ?). Page keys
// (the deck's y/n/j/k, Home's j/k/space, the item's w/u) are handled by the
// pages themselves; chords are caught first so they never collide.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { hasModifier, isTyping } from './keys';

export type ToastTone = 'info' | 'good' | 'bad' | 'needs' | 'alarm';
export interface ToastOpts {
  href?: string;          // the whole toast opens this (an item, the deck)
  sticky?: boolean;       // stays until dismissed (alarms)
  key?: string;           // a toast with the same key is replaced, not stacked
  ms?: number;            // how long it stays (non-sticky)
}
export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  action?: { label: string; run: () => void };
  href?: string;
  sticky?: boolean;
  key?: string;
}

interface ConfirmOpts { title: string; body?: string; ok?: string; cancel?: string; danger?: boolean }
interface PendingConfirm extends ConfirmOpts { resolve: (ok: boolean) => void }

interface UiValue {
  commandOpen: boolean;
  openCommand: (prefill?: string) => void;
  closeCommand: () => void;
  commandPrefill: string;
  helpOpen: boolean;
  setHelpOpen: (v: boolean) => void;
  // True while any overlay owns the keyboard; page keys stay out of the way.
  modalOpen: boolean;
  toast: (text: string, tone?: ToastTone, action?: Toast['action'], opts?: ToastOpts) => void;
  toasts: Toast[];
  dismissToast: (id: number) => void;
  confirm: (opts: ConfirmOpts) => Promise<boolean>;
}

const UiContext = createContext<UiValue | null>(null);

export function useUi(): UiValue {
  const v = useContext(UiContext);
  if (!v) throw new Error('useUi outside UiProvider');
  return v;
}

export const CHORDS: Record<string, string> = {
  h: '/', d: '/deck', b: '/since', p: '/projects', t: '/team', l: '/launch', r: '/runs', s: '/settings',
};

const MAX_PASSING = 3; // non-sticky toasts on screen at once

export function UiProvider({ children }: { children: ReactNode }) {
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandPrefill, setPrefill] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, number>());
  const navigate = useNavigate();
  const commandOpenRef = useRef(commandOpen);
  commandOpenRef.current = commandOpen;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const dismissToast = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts(t => t.filter(x => x.id !== id));
  }, []);

  const toast = useCallback((text: string, tone: ToastTone = 'info', action?: Toast['action'], opts: ToastOpts = {}) => {
    const id = nextId.current++;
    const sticky = opts.sticky ?? tone === 'alarm';
    const t: Toast = { id, text, tone, action, href: opts.href, sticky, key: opts.key };
    setToasts(list => {
      const replaced = opts.key ? list.filter(x => x.key === opts.key) : [];
      for (const r of replaced) { window.clearTimeout(timers.current.get(r.id)); timers.current.delete(r.id); }
      const rest = opts.key ? list.filter(x => x.key !== opts.key) : list;
      const stuck = rest.filter(x => x.sticky);
      const passing = rest.filter(x => !x.sticky).slice(-(MAX_PASSING - 1));
      return [...stuck, ...passing, t];
    });
    if (!sticky) {
      const ms = opts.ms ?? (tone === 'bad' ? 8000 : action || opts.href ? 7000 : 4000);
      timers.current.set(id, window.setTimeout(() => dismissToast(id), ms));
    }
  }, [dismissToast]);

  useEffect(() => () => { for (const t of timers.current.values()) window.clearTimeout(t); }, []);

  const confirm = useCallback((opts: ConfirmOpts) => new Promise<boolean>(resolve => {
    pendingRef.current?.resolve(false);
    setPending({ ...opts, resolve });
  }), []);

  const settle = useCallback((ok: boolean) => {
    setPending(p => { p?.resolve(ok); return null; });
  }, []);

  const openCommand = useCallback((prefill = '') => { setPrefill(prefill); setCommandOpen(true); }, []);
  const closeCommand = useCallback(() => setCommandOpen(false), []);

  // Global keys, in the capture phase so a chord's second key never reaches a page.
  useEffect(() => {
    let gAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if (pendingRef.current) return; // the confirm dialog handles its own keys
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen(o => !o);
        setPrefill('');
        return;
      }
      if (e.key === 'Escape') {
        setHelpOpen(false);
        if (commandOpenRef.current) setCommandOpen(false);
        return;
      }
      if (isTyping(e) || hasModifier(e) || e.defaultPrevented) return;
      if (commandOpenRef.current) return;
      const now = Date.now();
      if (gAt && now - gAt < 1200) {
        gAt = 0;
        const to = CHORDS[e.key.toLowerCase()];
        if (to) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setHelpOpen(false);
          navigate(to);
        }
        return;
      }
      if (e.key === 'g') { gAt = now; e.stopImmediatePropagation(); return; }
      if (e.key === '/') { e.preventDefault(); setPrefill(''); setCommandOpen(true); return; }
      if (e.key === '?') { e.preventDefault(); setHelpOpen(h => !h); return; }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [navigate]);

  const modalOpen = commandOpen || helpOpen || pending !== null;

  const value = useMemo<UiValue>(() => ({
    commandOpen, openCommand, closeCommand, commandPrefill, helpOpen, setHelpOpen, modalOpen,
    toast, toasts, dismissToast, confirm,
  }), [commandOpen, openCommand, closeCommand, commandPrefill, helpOpen, modalOpen, toast, toasts, dismissToast, confirm]);

  return (
    <UiContext.Provider value={value}>
      {children}
      {pending && <ConfirmDialog p={pending} settle={settle} />}
    </UiContext.Provider>
  );
}

function ConfirmDialog({ p, settle }: { p: PendingConfirm; settle: (ok: boolean) => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); settle(false); }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [settle]);
  return (
    <div className="overlay overlay-confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"
      onMouseDown={e => { if (e.target === e.currentTarget) settle(false); }}>
      <div className="panel confirm confirm-small">
        <h2 id="confirm-title">{p.title}</h2>
        {p.body && <p className="muted">{p.body}</p>}
        <div className="row confirm-actions">
          <button className="btn btn-quiet" onClick={() => settle(false)}>{p.cancel ?? 'Not now'}</button>
          <button className={`btn push ${p.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => settle(true)} autoFocus>{p.ok ?? 'Yes'}</button>
        </div>
      </div>
    </div>
  );
}
