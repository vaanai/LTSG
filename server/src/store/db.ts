// The box's memory: one SQLite file. Uses Node's built-in sqlite, so there is
// nothing native to install on the server.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Item, Run, Decision, HqEvent, Note, Project, Plan, Risk, RanAs, Handoff, Wheel, DecisionOption,
} from '../types.ts';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT, remote TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main', checks TEXT NOT NULL DEFAULT '[]',
  merge TEXT NOT NULL DEFAULT 'owner', brief TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
  parent_id INTEGER REFERENCES items(id), origin_id INTEGER REFERENCES items(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'change', state TEXT NOT NULL DEFAULT 'new', source TEXT NOT NULL DEFAULT 'owner',
  plan TEXT, teammate TEXT, model TEXT, effort TEXT, risks TEXT NOT NULL DEFAULT '[]',
  outside_text INTEGER NOT NULL DEFAULT 0, branch TEXT, worktree TEXT, session_ref TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, merge_sha TEXT, result TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_event_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_state ON items(state);
CREATE INDEX IF NOT EXISTS items_project ON items(project_id);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL REFERENCES items(id), project_id TEXT NOT NULL,
  teammate TEXT NOT NULL, role TEXT NOT NULL, adapter TEXT NOT NULL,
  model_requested TEXT NOT NULL, effort_requested TEXT NOT NULL, ran_as TEXT, status TEXT NOT NULL,
  session_id TEXT, resume_of INTEGER, pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT,
  last_output_at TEXT NOT NULL, cost_usd REAL, turns INTEGER, denials TEXT NOT NULL DEFAULT '[]',
  result_text TEXT, handoff TEXT, log_path TEXT, wheel TEXT, error TEXT
);
CREATE INDEX IF NOT EXISTS runs_item ON runs(item_id);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER, project_id TEXT, kind TEXT NOT NULL,
  question TEXT NOT NULL, facts TEXT NOT NULL DEFAULT '', options TEXT NOT NULL, default_key TEXT,
  risk TEXT NOT NULL DEFAULT 'reversible', timeout_at TEXT, group_key TEXT, status TEXT NOT NULL DEFAULT 'open',
  answer TEXT, answer_note TEXT, answered_via TEXT, asked_by TEXT NOT NULL DEFAULT 'box',
  created_at TEXT NOT NULL, answered_at TEXT
);
CREATE INDEX IF NOT EXISTS decisions_status ON decisions(status);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL, project_id TEXT,
  item_id INTEGER, run_id INTEGER, actor TEXT NOT NULL, summary TEXT NOT NULL,
  importance TEXT NOT NULL DEFAULT 'info', data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_item ON events(item_id);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, item_id INTEGER, run_id INTEGER,
  author TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_item ON notes(item_id);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export const now = (): string => new Date().toISOString();

const j = <T>(s: unknown, fallback: T): T => {
  if (s === null || s === undefined || s === '') return fallback;
  try { return JSON.parse(String(s)) as T; } catch { return fallback; }
};

type Row = Record<string, unknown>;

function toProject(r: Row): Project {
  return { ...(r as unknown as Project), checks: j<string[]>(r.checks, []) };
}
function toItem(r: Row): Item {
  return {
    ...(r as unknown as Item),
    plan: j<Plan | null>(r.plan, null),
    risks: j<Risk[]>(r.risks, []),
  };
}
function toRun(r: Row): Run {
  return {
    ...(r as unknown as Run),
    ran_as: j<RanAs | null>(r.ran_as, null),
    denials: j<string[]>(r.denials, []),
    handoff: j<Handoff | null>(r.handoff, null),
    wheel: j<Wheel | null>(r.wheel, null),
  };
}
function toDecision(r: Row): Decision {
  return { ...(r as unknown as Decision), options: j<DecisionOption[]>(r.options, []) };
}
function toEvent(r: Row): HqEvent {
  return { ...(r as unknown as HqEvent), data: j<Record<string, unknown>>(r.data, {}) };
}

const JSON_COLS = new Set(['plan', 'risks', 'checks', 'ran_as', 'denials', 'handoff', 'wheel', 'options', 'data']);

function enc(v: unknown, col: string): string | number | null {
  if (v === undefined || v === null) return null;
  if (JSON_COLS.has(col)) return typeof v === 'string' ? v : JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v as string | number;
}

export class Store {
  db: DatabaseSync;
  constructor(dataDir: string, file = 'hq.db') {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(file === ':memory:' ? ':memory:' : join(dataDir, file));
    this.db.exec(SCHEMA);
    this.migrate();
  }

  // Changes to the shape of an existing hq.db, each applied once.
  private migrate(): void {
    const cols = (this.db.prepare('PRAGMA table_info(items)').all() as Row[]).map(r => String(r.name));
    if (!cols.includes('origin_id')) this.inTransaction(() => {
      // origin_id: the item a follow-up grew out of. parent_id now means only "a piece of this
      // split item" (cancelling a parent cancels its pieces, never its follow-ups).
      // All in one transaction: a box stopped halfway would otherwise find the column there
      // next start and never move the follow-ups off parent_id.
      this.db.exec('ALTER TABLE items ADD COLUMN origin_id INTEGER REFERENCES items(id)');
      // Items filed under one that was never split were follow-ups all along.
      this.db.exec(`UPDATE items SET origin_id = parent_id, parent_id = NULL
        WHERE parent_id IS NOT NULL AND parent_id IN (
          SELECT id FROM items WHERE plan IS NULL OR json_valid(plan) = 0
            OR coalesce(json_array_length(json_extract(plan, '$.pieces')), 0) < 2)`);
      // Follow-ups from a handoff only named their origin in the body.
      const marked = this.db.prepare(`SELECT id, body FROM items WHERE origin_id IS NULL AND source = 'teammate' AND body LIKE '%(Follow-up from #%'`).all() as Row[];
      const set = this.db.prepare('UPDATE items SET origin_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM items WHERE id = ?)');
      for (const r of marked) {
        const m = /\(Follow-up from #(\d+):/.exec(String(r.body));
        if (m) set.run(Number(m[1]), Number(r.id), Number(m[1]));
      }
    });
    this.db.exec('CREATE INDEX IF NOT EXISTS items_origin ON items(origin_id)');
  }

  private inTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn(); this.db.exec('COMMIT'); } catch (err) { try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw err; }
  }

  private insert(table: string, obj: Record<string, unknown>): number {
    const cols = Object.keys(obj);
    const stmt = this.db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    const r = stmt.run(...cols.map(c => enc(obj[c], c)));
    return Number(r.lastInsertRowid);
  }
  private update(table: string, key: string, id: string | number, patch: Record<string, unknown>): void {
    const cols = Object.keys(patch).filter(c => patch[c] !== undefined);
    if (!cols.length) return;
    this.db.prepare(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE ${key} = ?`)
      .run(...cols.map(c => enc(patch[c], c)), id);
  }

  // ---- kv (runtime switches: paused, quiet, owner_seen) ----
  getKv(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as Row | undefined;
    return r ? String(r.value) : null;
  }
  setKv(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---- projects ----
  upsertProject(p: Partial<Project> & { id: string; name: string }): Project {
    const existing = this.getProject(p.id);
    const t = now();
    if (existing) {
      this.update('projects', 'id', p.id, { ...p, updated_at: t });
    } else {
      this.insert('projects', {
        repo_path: null, remote: null, default_branch: 'main', checks: [], merge: 'owner', brief: '', notes: '', paused: 0,
        ...p, created_at: t, updated_at: t,
      });
    }
    return this.getProject(p.id)!;
  }
  getProject(id: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return r ? toProject(r) : null;
  }
  listProjects(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY name').all() as Row[]).map(toProject);
  }

  // ---- items ----
  createItem(i: Partial<Item> & { project_id: string; title: string }): Item {
    const t = now();
    const id = this.insert('items', {
      body: '', kind: 'change', state: 'new', source: 'owner', risks: [], outside_text: 0, attempts: 0, failures: 0,
      priority: 0, ...i, created_at: t, updated_at: t, last_event_at: t,
    });
    return this.getItem(id)!;
  }
  getItem(id: number): Item | null {
    const r = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Row | undefined;
    return r ? toItem(r) : null;
  }
  updateItem(id: number, patch: Partial<Item>): Item {
    this.update('items', 'id', id, { ...patch, updated_at: now() } as Record<string, unknown>);
    return this.getItem(id)!;
  }
  listItems(f: { project_id?: string; states?: string[]; parent_id?: number | null; origin_id?: number; limit?: number; since?: string } = {}): Item[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (f.project_id) { where.push('project_id = ?'); args.push(f.project_id); }
    if (f.states?.length) { where.push(`state IN (${f.states.map(() => '?').join(',')})`); args.push(...f.states); }
    if (f.parent_id === null) where.push('parent_id IS NULL');
    else if (f.parent_id !== undefined) { where.push('parent_id = ?'); args.push(f.parent_id); }
    if (f.origin_id !== undefined) { where.push('origin_id = ?'); args.push(f.origin_id); }
    if (f.since) { where.push('updated_at >= ?'); args.push(f.since); }
    const sql = `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY priority DESC, updated_at DESC LIMIT ${f.limit ?? 500}`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(toItem);
  }

  // ---- runs ----
  createRun(r: Partial<Run> & { item_id: number; project_id: string; teammate: string; role: Run['role']; adapter: string; model_requested: string; effort_requested: string }): Run {
    const t = now();
    const id = this.insert('runs', { status: 'starting', denials: [], ...r, started_at: t, last_output_at: t });
    return this.getRun(id)!;
  }
  getRun(id: number): Run | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return r ? toRun(r) : null;
  }
  updateRun(id: number, patch: Partial<Run>): Run {
    this.update('runs', 'id', id, patch as Record<string, unknown>);
    return this.getRun(id)!;
  }
  listRuns(f: { item_id?: number; statuses?: string[]; teammate?: string; limit?: number; since?: string } = {}): Run[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (f.item_id !== undefined) { where.push('item_id = ?'); args.push(f.item_id); }
    if (f.statuses?.length) { where.push(`status IN (${f.statuses.map(() => '?').join(',')})`); args.push(...f.statuses); }
    if (f.teammate) { where.push('teammate = ?'); args.push(f.teammate); }
    if (f.since) { where.push('started_at >= ?'); args.push(f.since); }
    const sql = `SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${f.limit ?? 500}`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(toRun);
  }

  // ---- decisions (the one inbox) ----
  createDecision(d: Partial<Decision> & { kind: Decision['kind']; question: string; options: DecisionOption[] }): Decision {
    const id = this.insert('decisions', { facts: '', risk: 'reversible', status: 'open', asked_by: 'box', ...d, created_at: now() });
    return this.getDecision(id)!;
  }
  getDecision(id: number): Decision | null {
    const r = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Row | undefined;
    return r ? toDecision(r) : null;
  }
  updateDecision(id: number, patch: Partial<Decision>): Decision {
    this.update('decisions', 'id', id, patch as Record<string, unknown>);
    return this.getDecision(id)!;
  }
  listDecisions(f: { status?: string; item_id?: number; limit?: number } = {}): Decision[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (f.status) { where.push('status = ?'); args.push(f.status); }
    if (f.item_id !== undefined) { where.push('item_id = ?'); args.push(f.item_id); }
    const sql = `SELECT * FROM decisions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${f.limit ?? 200}`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(toDecision);
  }

  // ---- events ----
  addEvent(e: Omit<HqEvent, 'id' | 'ts'>): HqEvent {
    const id = this.insert('events', { ...e, ts: now() });
    if (e.item_id) this.db.prepare('UPDATE items SET last_event_at = ? WHERE id = ?').run(now(), e.item_id);
    return this.getEvent(id)!;
  }
  getEvent(id: number): HqEvent | null {
    const r = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined;
    return r ? toEvent(r) : null;
  }
  listEvents(f: { item_id?: number; project_id?: string; after_id?: number; since?: string; min_importance?: string[]; limit?: number } = {}): HqEvent[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (f.item_id !== undefined) { where.push('item_id = ?'); args.push(f.item_id); }
    if (f.project_id) { where.push('project_id = ?'); args.push(f.project_id); }
    if (f.after_id !== undefined) { where.push('id > ?'); args.push(f.after_id); }
    if (f.since) { where.push('ts >= ?'); args.push(f.since); }
    if (f.min_importance?.length) { where.push(`importance IN (${f.min_importance.map(() => '?').join(',')})`); args.push(...f.min_importance); }
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${f.limit ?? 200}`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(toEvent);
  }

  // ---- notes (handoffs, lessons, context) ----
  addNote(n: Omit<Note, 'id' | 'created_at'>): Note {
    const id = this.insert('notes', { ...n, created_at: now() });
    return this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as unknown as Note;
  }
  listNotes(f: { item_id?: number; project_id?: string; kind?: string; limit?: number } = {}): Note[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (f.item_id !== undefined) { where.push('item_id = ?'); args.push(f.item_id); }
    if (f.project_id) { where.push('project_id = ?'); args.push(f.project_id); }
    if (f.kind) { where.push('kind = ?'); args.push(f.kind); }
    const sql = `SELECT * FROM notes ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${f.limit ?? 100}`;
    return this.db.prepare(sql).all(...args) as unknown as Note[];
  }
}
