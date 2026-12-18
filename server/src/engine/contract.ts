// What the HTTP layer, Grok Bot bridge and team MCP endpoint can ask of the
// engine. The engine implements this; nothing outside the engine touches
// item states directly.
import type { Item, Run, Decision, HqEvent, Note, Project, Effort, Source, Handoff, Risk } from '../types.ts';
import type { TeammateConfig } from '../config.ts';

export interface ItemSummary extends Item {
  project_name: string;
  teammate_name: string | null;
  waiting_on: string;        // plain words: "checks 2/3", "you", "a free slot", "Claude limit"
  latest_line: string;       // last progress line from the run
  running_for_s: number | null;
  ran_as_warning: boolean;   // something weaker than asked for loaded
  open_decision_id: number | null;
}

export interface Board {
  needs_you: Decision[];
  moving: ItemSummary[];      // planning, running, checking
  waiting: ItemSummary[];     // queued (for a slot or a pull teammate) and review waiting on merge queue
  stuck: ItemSummary[];       // stuck, failed, unverified
  done_today: ItemSummary[];
  paused: boolean;
  quiet: boolean;
  owner_present: boolean;
  meters: {
    runs_today: number;
    active_runs: number;
    cost_today_usd: number;
    cost_week_usd: number;
  };
  numbers: {                  // the four numbers, over the last 7 days
    pickup_minutes_median: number | null;
    retries_per_change: number | null;
    undo_rate: number | null;
    owner_decisions_7d: number;
  };
}

export interface ItemDetail {
  item: ItemSummary;
  project: Project;
  children: ItemSummary[];
  runs: Run[];
  events: HqEvent[];
  notes: Note[];
  decisions: Decision[];
  diffstat: { files: { path: string; added: number; removed: number }[]; summary: string } | null;
  follow_ups: ItemSummary[]; // items that grew out of this one (origin_id = its id)
}

export interface RecordRow {
  teammate: string;
  model: string;
  kind: string;
  runs: number;
  succeeded: number;
  failed: number;
  unverified: number;
  merged: number;
  undone: number;
  review_asked: number;
  review_skipped: number;
  review_skipped_undone: number;
  avg_cost_usd: number | null;
  avg_minutes: number | null;
}

export interface TeamView {
  teammates: (TeammateConfig & { active_runs: number; queued: number })[];
  record: RecordRow[];
  lessons: Note[];
  // The routing guidance he approved from a weekly look (the planner reads it every plan).
  routing?: { text: string; approved_at: string; decision_id: number } | null;
}

export interface SinceView {
  since: string;
  lines: string[];            // plain summary lines, the same text Grok Bot would send
  done: ItemSummary[];
  needs_you: Decision[];
  alarms: HqEvent[];
}

export interface AskOpts {
  project_id?: string;
  source: Source;
  actor?: string;
  outside_text?: boolean;
  origin_id?: number;        // the item this grew out of (a follow-up); never a split piece's parent
  priority?: number;
}

export interface LaunchOpts {
  project_id: string;
  teammate: string;
  model?: string;            // defaults to the teammate's default_model
  effort?: Effort | string;  // defaults to the teammate's default_effort
  title?: string;            // defaults to the body's first line
  body: string;
  attempts?: number;         // best of N
  review?: boolean;          // force a reviewer
  kind?: 'change' | 'research';
}

export type ItemAction = 'merge' | 'merge_anyway' | 'changes' | 'undo' | 'retry' | 'cancel' | 'reply' | 'raise' | 'lower' | 'stop';
export type ControlAction = 'pause' | 'resume' | 'quiet' | 'normal' | 'restart' | 'backup' | 'weekly_look';

// What a teammate can do through the team tools (MCP).
export interface TeamOps {
  board(caller: string, project_id?: string): { projects: Project[]; items: ItemSummary[]; needs_you: number };
  itemContext(caller: string, item_id: number): ItemDetail;
  fileItem(caller: string, p: { project_id: string; title: string; body: string; outside_text?: boolean; origin_id?: number }): Item;
  nextWork(caller: string): Item[];           // items assigned to a pull teammate (duet, muse) that wait to be claimed
  claim(caller: string, item_id: number): Item;
  handoff(caller: string, item_id: number, h: Handoff): Item;
  askOwner(caller: string, p: { item_id?: number; project_id?: string; question: string; facts?: string; options: { key: string; label: string }[]; default_key?: string; risk?: Risk }): Decision;
  addNote(caller: string, p: { project_id: string; item_id?: number; body: string; kind?: 'lesson' | 'context' }): Note;
  wake(caller: string, p: { item_id: number; teammate?: string; reason: string }): Item;
  // Replaces a project's short notes (the team's living memory) with a new version.
  updateProjectNotes(caller: string, p: { project_id: string; notes: string; why: string }): Project;
}

export interface EngineApi {
  ask(text: string, opts: AskOpts): Item;
  launch(opts: LaunchOpts): Item;
  answer(decision_id: number, key: string, note: string | null, via: 'desk' | 'grokbot' | 'api' | 'timer'): Decision;
  itemAction(item_id: number, action: ItemAction, note?: string | null): Item;
  board(): Board;
  items(f: { project_id?: string; states?: string[]; limit?: number }): ItemSummary[];
  itemDetail(item_id: number): ItemDetail;
  diff(item_id: number): string;
  team(): TeamView;
  since(ts: string): SinceView;
  control(action: ControlAction, via: string): { paused: boolean; quiet: boolean };
  // hq.db backups: where they go, when, and the ones on disk (newest first).
  backups?(): { dir: string; time: string; enabled: boolean; keep: number; backups: { name: string; bytes: number; at: string }[]; failed_at: string | null };
  ops: TeamOps;
}
