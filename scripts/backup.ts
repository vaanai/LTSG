// A backup of the box's memory (hq.db) right now, next to the nightly ones.
// Safe while the box runs: SQLite's online backup reads a consistent copy.
//
//   node --disable-warning=ExperimentalWarning scripts/backup.ts
//
// (The box takes one by itself every night; POST /api/control {"action":"backup"}
// asks the running box for one too.) Restoring is in docs/SETUP.md, "Backups".
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSettings } from '../server/src/config.ts';
import { backupDb, sizeWords } from '../server/src/engine/backup.ts';
import { localClock } from '../server/src/engine/util.ts';

const settings = loadSettings();
const file = join(settings.data_dir, 'hq.db');
if (!existsSync(file)) {
  console.error(`There's no ${file} to back up.`);
  process.exit(1);
}
const dir = settings.backup?.dir ? resolve(settings.data_dir, settings.backup.dir) : join(settings.data_dir, 'backups');
const name = `hq-${localClock(settings.timezone).day}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.db`;
const db = new DatabaseSync(file, { readOnly: true });
try {
  const r = await backupDb(db, dir, name, Math.max(1, settings.backup?.keep ?? 14));
  console.log(`Backed up to ${r.path} (${sizeWords(r.bytes)}, ${r.items} items).${r.removed.length ? ` Removed the oldest: ${r.removed.join(', ')}.` : ''}`);
} catch (err) {
  console.error(`The backup didn't work: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  db.close();
}
