// Shapes the desk reads from the HQ box.
//
// COPIED BY HAND from the server; keep in sync when these change:
//   server/src/types.ts            (Project … Note)
//   server/src/engine/contract.ts  (ItemSummary, Board, ItemDetail, RecordRow,
//                                   TeamView, SinceView, LaunchOpts, ItemAction, ControlAction)
//   server/src/config.ts           (TeammateConfig, Settings — the desk only reads them)
//   docs/CONTRACT-REQUESTS.md      (BatchAnswerResult, LoginResult)
//
// Not mirrored on purpose: EngineApi/TeamOps (server-internal; the desk reaches
// the same things over HTTP, e.g. GET /api/items → engine.items()) and the
// adapters' RunResult (its remote_branch etc. never reach the desk directly).

export type ItemKind = 'change' | 'research' | 'question' | 'hunt' | 'ops' | 'project';

export type ItemState =
  | 'new'
  | 'planning'
  | 'waiting_owner'
  | 'queued'
  | 'running'
  | 'checking'
  | 'review'
  | 'done'
  | 'failed'
  | 'unverified'
  | 'stuck'
  | 'cancelled'
  | 'undone';

export type Risk = 'reversible' | 'public' | 'money' | 'irreversible' | 'secrets';

export type Source = 'owner' | 'grokbot' | 'teammate' | 'muse' | 'duet' | 'system';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface Project {
  id: string;
  name: string;
  repo_path: string | null;
  remote: string | null;
  default_branch: string;
  checks: string[];
  merge: 'auto' | 'owner';
  brief: string;
  notes: string;
  paused: number;
  created_at: string;
  updated_at: string;
}

export interface PlanPiece {
  title: string;
  teammate: string;
  model: string;
  effort: Effort | string;
  brief: string;
  done_when: string;
  risks: Risk[];
  attempts?: number;
  review?: boolean;
}

export interface Plan {
  kind: ItemKind;
  summary: string;
  answer?: string;
  pieces: PlanPiece[];
  needs_owner?: string;
  estimate?: string;
  project_id?: string;    // the project the planner put it in, when he didn't name one
  project_why?: string;   // the planner's reason, in a few words
  // How the project was chosen when he didn't name one: the planner read the ask
  // ("planner"), or no planner could run and the box guessed ("guessed").
  project_pick?: 'planner' | 'guessed';
}

export interface Item {
  id: number;
  project_id: string;
  parent_id: number | null;
  title: string;
  body: string;
  kind: ItemKind;
  state: ItemState;
  source: Source;
  plan: Plan | null;
  teammate: string | null;
  model: string | null;
  effort: string | null;
  risks: Risk[];
  outside_text: number;
  branch: string | null;
  worktree: string | null;
  session_ref: string | null;
  attempts: number;
  failures: number;
  merge_sha: string | null;
  result: string | null;
  priority: number;
  created_at: string;
  updated_at: string;
  last_event_at: string;
  // The item this follow-up grew out of (independent work, never cancelled with it).
  // Optional here so a box from before it still reads.
  origin_id?: number | null;
}

export interface RanAs {
  model?: string;
  effort?: string;
  permission_mode?: string;
  tools?: number;
  mcp_servers?: { name: string; status: string }[];
  skills?: number;
  setting_sources?: string;
  cwd?: string;
  version?: string;
  user?: string;
  warnings: string[];
}

export type RunStatus = 'starting' | 'running' | 'succeeded' | 'failed' | 'unverified' | 'cancelled' | 'timeout';

export interface Handoff {
  did: string;
  evidence: string;
  not_done: string;
  unsure: string;
  next: string;
  review_wanted: boolean;
  review_reason?: string;
  follow_ups?: { title: string; body: string; project?: string }[];
  lesson?: string;
}

export interface Wheel {
  kind: 'command' | 'url';
  label: string;
  value: string;
}

export interface Run {
  id: number;
  item_id: number;
  project_id: string;
  teammate: string;
  role: 'planner' | 'builder' | 'reviewer' | 'researcher' | 'retry';
  adapter: string;
  model_requested: string;
  effort_requested: string;
  ran_as: RanAs | null;
  status: RunStatus;
  session_id: string | null;
  resume_of: number | null;
  pid: number | null;
  started_at: string;
  ended_at: string | null;
  last_output_at: string;
  cost_usd: number | null;
  turns: number | null;
  denials: string[];
  result_text: string | null;
  handoff: Handoff | null;
  log_path: string | null;
  wheel: Wheel | null;
  error: string | null;
}

export interface DecisionOption {
  key: string;
  label: string;
  effect?: string;
}

export interface Decision {
  id: number;
  item_id: number | null;
  project_id: string | null;
  kind: 'plan' | 'merge' | 'question' | 'unverified' | 'restart' | 'stuck' | 'other';
  question: string;
  facts: string;
  options: DecisionOption[];
  default_key: string | null;
  risk: Risk;
  timeout_at: string | null;
  group_key: string | null;
  status: 'open' | 'answered' | 'expired' | 'withdrawn';
  answer: string | null;
  answer_note: string | null;
  answered_via: 'desk' | 'grokbot' | 'timer' | 'api' | null;
  asked_by: string;
  created_at: string;
  answered_at: string | null;
}

export type Importance = 'info' | 'notable' | 'needs_owner' | 'alarm';

export interface HqEvent {
  id: number;
  ts: string;
  type: string;
  project_id: string | null;
  item_id: number | null;
  run_id: number | null;
  actor: string;
  summary: string;
  importance: Importance;
  data: Record<string, unknown>;
}

export interface Note {
  id: number;
  project_id: string | null;
  item_id: number | null;
  run_id: number | null;
  author: string;
  kind: 'handoff' | 'lesson' | 'context' | 'owner' | 'review' | 'check';
  body: string;
  created_at: string;
}

// ---- engine/contract.ts ----

export interface ItemSummary extends Item {
  project_name: string;
  teammate_name: string | null;
  waiting_on: string;
  latest_line: string;
  running_for_s: number | null;
  ran_as_warning: boolean;
  open_decision_id: number | null;
}

export interface Board {
  needs_you: Decision[];
  moving: ItemSummary[];
  waiting: ItemSummary[];
  stuck: ItemSummary[];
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
  numbers: {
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
  follow_ups?: ItemSummary[];  // items that grew out of this one (origin_id = its id); absent on older boxes
  diffstat: { files: { path: string; added: number; removed: number }[]; summary: string } | null;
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

// ---- config.ts ----

export interface TeammateConfig {
  id: string;
  name: string;
  adapter: 'claude' | 'grok-cli' | 'grok-cloud' | 'pull' | 'mock';
  enabled: boolean;
  vendor: 'anthropic' | 'xai' | 'other';
  good_at: string;
  models: string[];
  default_model: string;
  default_effort: string;
  max_parallel: number;
  bin?: string;                   // CLI binary for local adapters
  env?: Record<string, string>;   // extra non-secret environment for the run
  permission_args?: string[];     // permission flags for unattended runs ([] = the tool's normal mode)
  args?: string[];                // other CLI arguments added to every run (e.g. ["--autocompact", "1M"])
  pass_env?: string[];            // box environment variables passed through to this teammate
  agent_url?: string;             // Grok cloud agents: link pattern when the API returns none; {id} is replaced
}

// The desk shows settings read-only; anything beyond these fields is shown as-is.
export interface Settings {
  owner_name: string;
  timezone: string;
  port: number;
  host: string;
  public_url: string;
  data_dir: string;
  planner: { teammate: string; model: string; effort: string };
  reviewer: { teammate: string; model: string; effort: string; money_model: string; money_effort: string };
  plan_autostart_seconds: number;
  merge_card_timeout_minutes: number;
  stall_minutes: number;
  run_wall_clock_minutes: number;
  max_concurrent_runs: number;
  retry: { same_session_first: boolean; switch_vendor_after: number; give_up_after: number };
  owner_present_minutes: number;
  grokbot: { enabled: boolean; min_importance: 'notable' | 'needs_owner' | 'alarm' | string };
  alarm: { telegram: boolean; heartbeat_minutes: number };
  github: { enabled: boolean; [k: string]: unknown };
  teammates: TeammateConfig[];
  [k: string]: unknown;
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
  lines: string[];
  done: ItemSummary[];
  needs_you: Decision[];
  alarms: HqEvent[];
}

export interface LaunchOpts {
  project_id: string;
  teammate: string;
  model: string;
  effort: Effort | string;
  title: string;
  body: string;
  attempts?: number;
  review?: boolean;
  kind?: 'change' | 'research';
}

export type ItemAction = 'merge' | 'merge_anyway' | 'changes' | 'undo' | 'retry' | 'cancel' | 'reply' | 'raise' | 'lower' | 'stop';
export type ControlAction = 'pause' | 'resume' | 'quiet' | 'normal' | 'restart' | 'backup' | 'weekly_look';

// ---- docs/CONTRACT-REQUESTS.md / docs/API.md ----

export interface BatchAnswerResult {
  answered: number[];
  skipped: { id: number; reason: string }[];
}

export interface LoginResult {
  ok: boolean;
  dev?: boolean;
}

export interface Me {
  owner_name: string;
  timezone: string;
  present: boolean;
}

export interface ControlResult {
  paused: boolean;
  quiet: boolean;
}

export interface SettingsView {
  settings: Settings;
  secrets_set: Record<string, boolean>;
}

// GET /api/backups: the hq.db copies on disk, newest first.
export interface BackupsView {
  dir: string;
  enabled: boolean;
  time: string;              // when the nightly one runs, e.g. "03:30"
  keep: number;
  backups: { name: string; bytes: number; at: string }[];
  failed_at: string | null;  // the last scheduled backup that didn't work, if any
}

// A changed file the project's checks lean on (item.checks_edited data.files).
export interface CheckEdit { path: string; why: string }
