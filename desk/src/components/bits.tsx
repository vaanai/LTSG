// Small shared pieces: state pill, risk tag, model tag, sections, empty states.
import { useState, type ReactNode } from 'react';
import type { ItemState, Risk } from '../api/types';
import { RISK_HINT, RISK_LABEL, STATE_LABEL, stateTone } from '../lib/format';

export function StatePill({ state }: { state: ItemState }) {
  return <span className={`pill tone-${stateTone(state)}`}><span className="dot" aria-hidden />{STATE_LABEL[state] ?? state}</span>;
}

export function RiskTag({ risk }: { risk: Risk }) {
  return <span className={`risk risk-${risk}`} title={RISK_HINT[risk]}>{RISK_LABEL[risk] ?? risk}</span>;
}

// "Claude Code · opus · high"
export function WhoTag({ who, model, effort, warn }: { who?: string | null; model?: string | null; effort?: string | null; warn?: boolean }) {
  const parts = [who, model, effort].filter(Boolean);
  if (!parts.length) return null;
  return (
    <span className={`who${warn ? ' who-warn' : ''}`} title={warn ? 'Something weaker than asked for loaded. Open the item to see what.' : undefined}>
      {warn && <span aria-label="warning">⚠ </span>}{parts.join(' · ')}
    </span>
  );
}

export function Section({ title, count, right, children, id, className = '' }: {
  title: string; count?: number; right?: ReactNode; children: ReactNode; id?: string; className?: string;
}) {
  return (
    <section className={`section ${className}`} id={id} aria-labelledby={id ? `${id}-h` : undefined}>
      <header className="section-head">
        <h2 id={id ? `${id}-h` : undefined}>{title}{count !== undefined && <span className="count">{count}</span>}</h2>
        {right}
      </header>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Loading({ what = 'Loading' }: { what?: string }) {
  return <p className="empty loading" aria-live="polite">{what}…</p>;
}

export function ErrorLine({ error, retry }: { error: string; retry?: () => void }) {
  return (
    <p className="error-line" role="alert">
      {error}{retry && <> <button className="btn-link" onClick={retry}>Try again</button></>}
    </p>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd>{children}</kbd>;
}

// Copy text to the clipboard with a short "Copied" state.
export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn btn-small"
      onClick={async () => {
        try { await navigator.clipboard.writeText(text); } catch {
          const ta = document.createElement('textarea');
          ta.value = text; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); } finally { ta.remove(); }
        }
        setDone(true);
        window.setTimeout(() => setDone(false), 1500);
      }}
    >{done ? 'Copied' : label}</button>
  );
}
