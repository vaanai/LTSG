// Small text helpers for messages that reach the owner's phone.
import type { Hq } from '../engine/hq.ts';
import type { Decision } from '../types.ts';

export function deskLink(hq: Hq, item_id?: number | null): string {
  const base = hq.settings.public_url.replace(/\/+$/, '');
  return item_id ? `${base}/items/${item_id}` : `${base}/`;
}

export function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

// "1. Merge (default)  2. Ask for changes"
export function choicesLine(d: Decision): string {
  return d.options.map((o, i) => `${i + 1}. ${o.label}${o.key === d.default_key ? ' (default)' : ''}`).join('  ');
}
