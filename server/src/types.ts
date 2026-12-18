// Shared shapes for the whole box. Kept plain (no enums) so Node can run the
// TypeScript directly with type stripping.

export type ItemKind = 'change' | 'research' | 'question' | 'hunt' | 'ops' | 'project';

// Where an item stands. "waiting_owner" means a card is open on it.
export type ItemState =
  | 'new'          // just arrived, planner not started
  | 'planning'     // planner is writing the brief
  | 'waiting_owner'// a decision card is open (plan, merge, question from a teammate)
  | 'queued'       // ready for a teammate, waiting for a free slot (or for a pull teammate to claim it)
  | 'running'      // a teammate is working on it
  | 'checking'     // checks (and a reviewer, if asked for) are running
  | 'review'       // finished work waiting to be merged (owner or merge queue)
  | 'done'         // finished: merged, answered, or research delivered
  | 'failed'       // gave up after retries; stays visible
  | 'unverified'   // the run claimed success but steps were refused or proof is missing
  | 'stuck'        // nothing has happened for longer than expected
  | 'cancelled'
  | 'undone';      // merged then reverted

// Things that always come to the owner, whatever anyone judges. Only these live in code.
export type Risk = 'reversible' | 'public' | 'money' | 'irreversible' | 'secrets';

export type Source = 'owner' | 'grokbot' | 'teammate' | 'muse' | 'duet' | 'system';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface Project {
  id: string;            // slug, e.g. "hq", "pm"
  name: string;
  repo_path: string | null;   // local clone the box works in (null for non-code projects)
  remote: string | null;      // git remote name to push to after a merge, e.g. "origin"
  default_branch: string;
  checks: string[];           // shell commands that must pass before a merge
  merge: 'auto' | 'owner';    // auto = the box merges after checks; owner = a card asks first
  brief: string;              // what the owner wants from this project, in his words
  notes: string;              // short living memory the team keeps up to date
  paused: number;             // 0/1
  created_at: string;
  updated_at: string;
}

export interface PlanPiece {
  title: string;
  teammate: string;       // teammate id from settings, e.g. "claude", "grok-cloud"
  model: string;
  effort: Effort | string;
  brief: string;          // what to do and why, pointing at the repo rather than replacing it
  done_when: string;      // how we'll know it worked
  risks: Risk[];          // anything that must come to the owner
  attempts?: number;      // parallel attempts (best of N)
  review?: boolean;       // the planner's suggestion; the teammate can still decide
}

export interface Plan {
  kind: ItemKind;
  summary: string;        // one or two sentences the owner reads on the card
  answer?: string;        // for questions: the answer itself
  pieces: PlanPiece[];
  needs_owner?: string;   // why it needs him, if it does
  estimate?: string;
  project_id?: string;    // the project the planner put it in, when he didn't name one
  project_why?: string;   // the planner's reason, in a few words
  // How the item's project was chosen when he didn't name it: the planner read the ask
  // and the briefs ("planner"), or no planner could run and the box went with the most
  // recently active project ("guessed"). Absent when he (or a teammate) named it.
  project_pick?: 'planner' | 'guessed';
}

export interface Item {
  id: number;
  project_id: string;
  parent_id: number | null;  // the split item this is a piece of (its pieces finish it; cancelling it cancels them)
  origin_id: number | null;  // the item this follow-up grew out of (independent work: never cancelled with it)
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
  outside_text: number;   // 1 if built from text that came from outside (emails, reviews, web)
  branch: string | null;
  worktree: string | null;
  session_ref: string | null; // vendor session/agent id of the latest run, for warm retries
  attempts: number;           // runs so far
  failures: number;           // failed checks/runs so far
  merge_sha: string | null;   // merge commit, for undo
  result: string | null;      // answer or summary shown on Done
  priority: number;           // higher first
  created_at: string;
  updated_at: string;
  last_event_at: string;
}

export interface RanAs {
  model?: string;          // what actually loaded
  effort?: string;
  permission_mode?: string;
  tools?: number;
  mcp_servers?: { name: string; status: string }[];
  skills?: number;
  setting_sources?: string;
  cwd?: string;
  version?: string;
  user?: string;           // the user it ran as, when that isn't the box's own (the runner)
  warnings: string[];      // anything weaker than asked for; shown red on the desk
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
  lesson?: string;          // something worth remembering for next time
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

// How the owner takes over a run in the real tool.
export interface Wheel {
  kind: 'command' | 'url';
  label: string;
  value: string;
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
  timeout_at: string | null;   // only reversible cards act on their default by themselves
  group_key: string | null;    // similar cards group on the desk
  status: 'open' | 'answered' | 'expired' | 'withdrawn';
  answer: string | null;
  answer_note: string | null;
  answered_via: 'desk' | 'grokbot' | 'timer' | 'api' | null;
  asked_by: string;            // teammate or "box"
  created_at: string;
  answered_at: string | null;
}

export interface DecisionOption {
  key: string;      // stable id sent back when answering, e.g. "go", "merge"
  label: string;    // what the owner sees
  effect?: string;  // one line on what happens
}

export type Importance = 'info' | 'notable' | 'needs_owner' | 'alarm';

export interface HqEvent {
  id: number;
  ts: string;
  type: string;           // e.g. "item.created", "run.finished", "decision.opened"
  project_id: string | null;
  item_id: number | null;
  run_id: number | null;
  actor: string;          // "owner", "box", teammate id
  summary: string;        // one plain line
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
