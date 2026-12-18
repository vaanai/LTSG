// What the box itself pushed. GitHub tells the box about every push to a
// default branch; the ones whose new head is a commit the box pushed are the
// box's own work, whatever login the push key shows up as. Kept in the store
// so it survives restarts; only the most recent few hundred are remembered.
import type { Hq } from './hq.ts';

const KEY = 'box_pushes';
const KEEP = 300;

function read(hq: Hq): string[] {
  try {
    const v = JSON.parse(hq.store.getKv(KEY) || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

// Called with the commit about to be pushed, before the push, so a webhook
// that arrives quickly still finds it.
export function rememberPush(hq: Hq, sha: string): void {
  const s = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(s)) return;
  const list = read(hq).filter(x => x !== s);
  list.push(s);
  hq.store.setKv(KEY, JSON.stringify(list.slice(-KEEP)));
}

export function pushedByBox(hq: Hq, sha: unknown): boolean {
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha) || /^0+$/.test(sha)) return false;
  const s = sha.toLowerCase();
  return read(hq).some(x => x === s || (x.length < s.length ? s.startsWith(x) : x.startsWith(s)));
}
