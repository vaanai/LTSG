// Loads the one settings file (non-secret numbers and choices) and the
// environment (secrets). Nothing secret is ever read from the settings file.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Project } from './types.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface TeammateConfig {
  id: string;                 // "claude", "grok-cli", "grok-cloud", "duet", "muse", "mock"
  name: string;               // shown on the desk
  adapter: 'claude' | 'grok-cli' | 'grok-cloud' | 'pull' | 'mock';
  enabled: boolean;
  vendor: 'anthropic' | 'xai' | 'other';
  good_at: string;            // one line the planner reads when routing
  models: string[];           // models this teammate can run, strongest first
  default_model: string;
  default_effort: string;
  max_parallel: number;
  // CLI binary for local adapters
  bin?: string;
  // extra environment for the run (non-secret, e.g. timeouts)
  env?: Record<string, string>;
  // Permission flags for unattended runs. Claude's default is
  // ["--dangerously-skip-permissions"], meant for the non-root builder
  // container on the owner's server; Grok CLI's is ["--always-approve"].
  // Set [] to run in the tool's normal permission mode.
  permission_args?: string[];
  // Any other CLI arguments to add to every run (e.g. ["--autocompact", "1M"]).
  args?: string[];
  // Names of box environment variables to pass through to this teammate
  // (box secrets are stripped from teammate runs unless listed here).
  pass_env?: string[];
  // Grok cloud agents: link to an agent when the API doesn't return one; {id} is replaced.
  agent_url?: string;
  // Run this teammate as another user (see `runner`). Unset: Claude and Grok CLI
  // follow runner.user, the practice teammate runs as the box. "" keeps it with the box.
  run_as?: string;
}

// Teammates as a separate user, walled off from the box's secrets (docs/SETUP.md,
// "Teammates and the box's secrets"). Off while `user` is empty.
export interface RunnerSettings {
  user: string;     // e.g. "hq-runner"
  sudo: string;     // absolute path to sudo
  group: string;    // the group the box and the runner share for worktrees ("" = leave groups alone)
  pkill: string;    // absolute path to pkill, which stops a run's leftovers as the runner
  check_shell?: string; // with `user` set, the project checks run as `<check_shell> -lc '<command>'` as the runner too
}

export interface Settings {
  owner_name: string;
  timezone: string;
  port: number;
  host: string;                 // bind address; put Tailscale in front, don't expose publicly
  public_url: string;           // how links in Grok Bot messages reach the desk (Tailscale name)
  data_dir: string;             // database, logs, worktrees
  planner: { teammate: string; model: string; effort: string };
  reviewer: { teammate: string; model: string; effort: string; money_model: string; money_effort: string };
  plan_autostart_seconds: number;     // a reversible plan starts on its own after this long unless you answer
  merge_card_timeout_minutes: number; // a reversible merge card merges on its own after this (0 = never)
  question_timeout_minutes: number;   // a teammate's reversible question with a default answers itself after this
  stall_minutes: number;              // no output for this long = teammate has gone quiet
  run_wall_clock_minutes: number;     // runaway guard only, never a quality limit
  max_concurrent_runs: number;
  retry: { same_session_first: boolean; switch_vendor_after: number; give_up_after: number };
  owner_present_minutes: number;      // desk seen within this long = owner is "at the desk"
  grokbot: { enabled: boolean; min_importance: 'notable' | 'needs_owner' | 'alarm' };
  alarm: { telegram: boolean; heartbeat_minutes: number };
  // bot_login: the GitHub login the box's pushes show as (optional; the box also remembers what it pushed).
  // label: issues with this label become work. repos: "owner/name" -> project id when the remote doesn't say.
  github: { enabled: boolean; bot_login?: string; label?: string; repos?: Record<string, string> };
  runner: RunnerSettings;
  // The box copies hq.db once a day at `time` (the owner's time zone) into `dir`
  // ("" = <data_dir>/backups), keeping the newest `keep`.
  backup: { enabled: boolean; time: string; keep: number; dir: string };
  // Once a week (day and time in his time zone) the planner reads the record and opens one
  // card proposing who should get which kind of work. Nothing changes without his answer.
  weekly_look: { enabled: boolean; day: string; time: string };
  teammates: TeammateConfig[];
  // Projects added on first start. After that the desk owns them (see seedProjects in main.ts).
  projects?: (Partial<Project> & { id: string; name: string })[];
}

export interface Secrets {
  ownerToken: string | null;          // HQ_OWNER_TOKEN: you log in to the desk with this
  grokbotWebhookUrl: string | null;   // GROKBOT_WEBHOOK_URL: where the box posts events for Grok Bot
  grokbotToken: string | null;        // GROKBOT_TOKEN: Grok Bot uses this to call the box
  grokApiKey: string | null;          // GROK_API_KEY: Grok Build cloud agents API
  grokApiBase: string;                // GROK_API_BASE (not secret, but per-account)
  telegramBotToken: string | null;    // TELEGRAM_BOT_TOKEN: separate alarm channel
  telegramChatId: string | null;      // TELEGRAM_CHAT_ID
  githubToken: string | null;         // GITHUB_TOKEN: push branches / read checks (optional)
  githubWebhookSecret: string | null; // GITHUB_WEBHOOK_SECRET
  mcpTokens: Record<string, string>;  // HQ_MCP_TOKEN_<NAME>=... one token per caller (muse, duet, ...)
}

function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

function deepMerge<T>(base: T, over: unknown): T {
  if (over === null || typeof over !== 'object' || Array.isArray(over)) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && v && typeof v === 'object' && !Array.isArray(v)
      ? deepMerge(b, v) : v;
  }
  return out as T;
}

export const DEFAULT_SETTINGS: Settings = {
  owner_name: 'Vaan',
  timezone: 'America/Los_Angeles',
  port: 7420,
  host: '127.0.0.1',
  public_url: 'http://localhost:7420',
  data_dir: 'data',
  planner: { teammate: 'claude', model: 'opus', effort: 'high' },
  reviewer: { teammate: 'claude', model: 'sonnet', effort: 'high', money_model: 'opus', money_effort: 'xhigh' },
  plan_autostart_seconds: 120,
  merge_card_timeout_minutes: 0,
  question_timeout_minutes: 30,
  stall_minutes: 20,
  run_wall_clock_minutes: 180,
  max_concurrent_runs: 6,
  retry: { same_session_first: true, switch_vendor_after: 2, give_up_after: 4 },
  owner_present_minutes: 5,
  grokbot: { enabled: true, min_importance: 'notable' },
  alarm: { telegram: true, heartbeat_minutes: 10 },
  github: { enabled: false, bot_login: '', label: 'hq', repos: {} },
  runner: { user: '', sudo: '/usr/bin/sudo', group: 'hq-work', pkill: '/usr/bin/pkill', check_shell: '/bin/bash' },
  backup: { enabled: true, time: '03:30', keep: 14, dir: '' },
  weekly_look: { enabled: true, day: 'monday', time: '09:00' },
  teammates: [],
};

export function loadSettings(): Settings {
  loadDotEnv(resolve(ROOT, '.env'));
  const path = process.env.HQ_SETTINGS ?? resolve(ROOT, 'hq.settings.json');
  const fallback = resolve(ROOT, 'config', 'hq.settings.example.json');
  const file = existsSync(path) ? path : fallback;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  delete raw.$comment;
  const s = deepMerge(DEFAULT_SETTINGS, raw);
  if (process.env.HQ_PORT) s.port = Number(process.env.HQ_PORT);
  if (process.env.HQ_HOST) s.host = process.env.HQ_HOST;
  if (process.env.HQ_DATA_DIR) s.data_dir = process.env.HQ_DATA_DIR;
  s.data_dir = resolve(ROOT, s.data_dir);
  return s;
}

export function loadSecrets(): Secrets {
  const e = process.env;
  const mcpTokens: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) {
    const m = k.match(/^HQ_MCP_TOKEN_([A-Z0-9_]+)$/);
    if (m && v) mcpTokens[m[1].toLowerCase()] = v;
  }
  return {
    ownerToken: e.HQ_OWNER_TOKEN || null,
    grokbotWebhookUrl: e.GROKBOT_WEBHOOK_URL || null,
    grokbotToken: e.GROKBOT_TOKEN || null,
    grokApiKey: e.GROK_API_KEY || null,
    grokApiBase: e.GROK_API_BASE || 'https://api.grok.com',
    telegramBotToken: e.TELEGRAM_BOT_TOKEN || null,
    telegramChatId: e.TELEGRAM_CHAT_ID || null,
    githubToken: e.GITHUB_TOKEN || null,
    githubWebhookSecret: e.GITHUB_WEBHOOK_SECRET || null,
    mcpTokens,
  };
}
