// j/k move keyboard focus through the rows of a page ([data-row] elements in
// document order). Each row handles its own keys once focused (space, enter,
// y…), so this only moves focus.
import { useEffect, type RefObject } from 'react';
import { hasModifier, isTyping } from './keys';

export function useRowKeys(ref: RefObject<HTMLElement | null>, blocked: boolean): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (blocked || isTyping(e) || hasModifier(e) || e.defaultPrevented) return;
      if (e.key !== 'j' && e.key !== 'k') return;
      const root = ref.current;
      if (!root) return;
      const rows = [...root.querySelectorAll<HTMLElement>('[data-row]')].filter(el => el.getClientRects().length > 0 || !el.hidden);
      if (!rows.length) return;
      const active = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-row]');
      const at = active ? rows.indexOf(active) : -1;
      const next = at === -1 ? (e.key === 'j' ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'j' ? 1 : -1)));
      e.preventDefault();
      const el = rows[next];
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: 'nearest' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ref, blocked]);
}

// Before a row goes away (answered, dismissed), hand focus to its neighbour so
// j/k keep going from the same place.
export function focusNeighbourRow(el: HTMLElement): void {
  const scope = el.closest('[data-rows]') ?? document;
  const rows = [...scope.querySelectorAll<HTMLElement>('[data-row]')].filter(r => r !== el && !el.contains(r));
  const after = rows.find(r => el.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING);
  const target = after ?? rows[rows.length - 1];
  target?.focus({ preventScroll: true });
}
