// Backups of the box's memory (hq.db). Once a day at a set time the box copies
// it with SQLite's VACUUM INTO, so the copy is consistent while the box keeps
// writing. The copy is written
// under a temporary name, checked, then renamed, so a file named hq-*.db is
// always a whole one. The newest `keep` are kept.
import * as sqlite from 'node:sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface BackupResult { path: string; bytes: number; items: number; removed: string[] }

const NAME = /^hq-\d{4}-\d{2}-\d{2}(-\d{6})?\.db$/;

// `name` is the file's name in `dir`, e.g. "hq-2026-12-18.db".
export async function backupDb(db: DatabaseSync, dir: string, name: string, keep: number): Promise<BackupResult> {
  mkdirSync(dir, { recursive: true });
  try { chmodSync(dir, 0o700); } catch { /* fine */ }
  const final = join(dir, name);
  const tmp = join(dir, `.${name}.partial`);
  rmSync(tmp, { force: true });
  // VACUUM INTO reads through the box's own connection, so it sees every committed
  // write (the write-ahead log included) and makes a compact copy in one step. hq.db
  // is small, so the short pause is cheaper than a copy stepped on another thread
  // while the box keeps writing on this connection.
  db.prepare('VACUUM INTO ?').run(tmp);
  try { chmodSync(tmp, 0o600); } catch { /* fine */ }
  // A copy that can't be opened and read is no backup. It's also made one plain file
  // (no write-ahead log beside it), so restoring is copying one file.
  let items = 0;
  const check = new sqlite.DatabaseSync(tmp);
  try {
    check.exec('PRAGMA journal_mode = DELETE');
    const ok = (check.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check;
    if (ok !== 'ok') throw new Error(`the copy didn't pass SQLite's check: ${ok ?? 'no answer'}`);
    items = Number((check.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n);
  } finally {
    check.close();
    for (const extra of ['-wal', '-shm', '-journal']) rmSync(tmp + extra, { force: true });
  }
  renameSync(tmp, final);
  return { path: final, bytes: statSync(final).size, items, removed: pruneBackups(dir, keep) };
}

// Keeps the newest `keep` backups (by when they were written) and removes the rest.
export function pruneBackups(dir: string, keep: number): string[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter(f => NAME.test(f)).map(f => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  const gone = files.slice(Math.max(1, keep)).map(x => x.f);
  for (const f of gone) rmSync(join(dir, f), { force: true });
  return gone;
}

export function listBackups(dir: string): { name: string; bytes: number; at: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => NAME.test(f)).map(f => { const st = statSync(join(dir, f)); return { name: f, bytes: st.size, at: st.mtime.toISOString() }; })
    .sort((a, b) => b.at.localeCompare(a.at));
}

export function sizeWords(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
