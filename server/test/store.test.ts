// The store opens an hq.db written by an older box and brings it up to date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store/db.ts';

test('an older hq.db gets origin_id: follow-ups move off parent_id, split pieces stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-store-'));
  try {
    const t = new Date().toISOString();
    const old = new DatabaseSync(join(dir, 'hq.db'));
    old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT, remote TEXT, default_branch TEXT NOT NULL DEFAULT 'main', checks TEXT NOT NULL DEFAULT '[]', merge TEXT NOT NULL DEFAULT 'owner', brief TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), parent_id INTEGER REFERENCES items(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'change', state TEXT NOT NULL DEFAULT 'new', source TEXT NOT NULL DEFAULT 'owner', plan TEXT, teammate TEXT, model TEXT, effort TEXT, risks TEXT NOT NULL DEFAULT '[]', outside_text INTEGER NOT NULL DEFAULT 0, branch TEXT, worktree TEXT, session_ref TEXT, attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, merge_sha TEXT, result TEXT, priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_event_at TEXT NOT NULL);`);
    old.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('p', 'P', t, t);
    const ins = old.prepare('INSERT INTO items (id, project_id, parent_id, title, body, source, plan, created_at, updated_at, last_event_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const two = JSON.stringify({ kind: 'change', summary: '', pieces: [{ title: 'a' }, { title: 'b' }] });
    const one = JSON.stringify({ kind: 'change', summary: '', pieces: [{ title: 'a' }] });
    ins.run(1, 'p', null, 'split', '', 'owner', two, t, t, t);
    ins.run(2, 'p', 1, 'piece a', '', 'owner', one, t, t, t);
    ins.run(3, 'p', null, 'single', '', 'owner', one, t, t, t);
    ins.run(4, 'p', 3, 'filed under it', '', 'duet', null, t, t, t);
    ins.run(5, 'p', null, 'Follow-up from #3', 'x\n\n(Follow-up from #3: single)', 'teammate', null, t, t, t);
    old.close();

    const store = new Store(dir);
    const get = (id: number) => store.getItem(id)!;
    assert.deepEqual([get(2).parent_id, get(2).origin_id], [1, null], 'a split piece stays a piece');
    assert.deepEqual([get(4).parent_id, get(4).origin_id], [null, 3], 'work filed under an unsplit item becomes a follow-up');
    assert.deepEqual([get(5).parent_id, get(5).origin_id], [null, 3], 'a handoff follow-up gets the link its body named');
    assert.deepEqual(store.listItems({ origin_id: 3 }).map(i => i.id).sort(), [4, 5]);
    store.db.close();
    // Opening it again changes nothing.
    const again = new Store(dir);
    assert.equal(again.getItem(4)!.origin_id, 3);
    again.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a migration that fails partway leaves the older hq.db as it was, and the next start finishes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hq-store-'));
  try {
    const t = new Date().toISOString();
    const old = new DatabaseSync(join(dir, 'hq.db'));
    old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT, remote TEXT, default_branch TEXT NOT NULL DEFAULT 'main', checks TEXT NOT NULL DEFAULT '[]', merge TEXT NOT NULL DEFAULT 'owner', brief TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), parent_id INTEGER REFERENCES items(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'change', state TEXT NOT NULL DEFAULT 'new', source TEXT NOT NULL DEFAULT 'owner', plan TEXT, teammate TEXT, model TEXT, effort TEXT, risks TEXT NOT NULL DEFAULT '[]', outside_text INTEGER NOT NULL DEFAULT 0, branch TEXT, worktree TEXT, session_ref TEXT, attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, merge_sha TEXT, result TEXT, priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_event_at TEXT NOT NULL);`);
    old.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('p', 'P', t, t);
    const ins = old.prepare('INSERT INTO items (id, project_id, parent_id, title, source, plan, created_at, updated_at, last_event_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(1, 'p', null, 'single', 'owner', null, t, t, t);
    ins.run(2, 'p', 1, 'filed under it', 'duet', null, t, t, t);
    // Stands in for the box stopping between adding the column and moving the follow-ups.
    old.exec(`CREATE TRIGGER stop_here BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'stopped'); END;`);
    old.close();

    assert.throws(() => new Store(dir), /stopped/);
    const look = new DatabaseSync(join(dir, 'hq.db'));
    const cols = (look.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map(r => r.name);
    assert.ok(!cols.includes('origin_id'), 'the half-done migration was rolled back');
    look.exec('DROP TRIGGER stop_here');
    look.close();

    const store = new Store(dir);
    assert.deepEqual([store.getItem(2)!.parent_id, store.getItem(2)!.origin_id], [null, 1]);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
