// How the box talks to a teammate. Each vendor gets one adapter. The engine
// never cares which vendor it is: it starts a run, watches progress, and gets
// a result with proof of what actually ran.
import type { Item, Project, Run, RanAs, Handoff, RunStatus, Wheel } from '../types.ts';
import type { TeammateConfig } from '../config.ts';
import type { LimitHit } from './limits.ts';
import type { RunAs } from './runas.ts';

export interface StartOpts {
  run: Run;
  item: Item;
  project: Project;
  teammate: TeammateConfig;
  prompt: string;            // the brief + context pack
  system: string;            // how this company works, appended to the tool's own system prompt
  cwd: string | null;        // worktree for code work, null for research
  model: string;             // pinned; never left to the tool's default
  effort: string;            // pinned
  resumeSessionId?: string;  // warm retry: continue the same session
  mcpConfigPath?: string;    // gives the teammate the team tools (file follow-ups, ask the owner, notes)
  logPath: string;           // raw output goes here, always
  wallClockMs: number;       // runaway guard
  repoUrl?: string | null;   // cloud teammates clone this (the project's remote URL)
  baseRef?: string;          // the branch cloud teammates start from
  runAs?: RunAs | null;      // start the CLI as this user through sudo (null: the box's own user)
  runnerGid?: number | null; // the shared group, for files the box writes for the runner
}

export interface Progress {
  session_id?: string;
  ran_as?: RanAs;
  line?: string;             // a short human line for the desk ("editing server/src/x.ts")
  wheel?: Wheel;
}

export interface RunResult {
  status: RunStatus;         // succeeded | failed | unverified | cancelled | timeout
  session_id: string | null;
  ran_as: RanAs | null;
  cost_usd: number | null;
  turns: number | null;
  denials: string[];         // any refused step makes the run "unverified", never "succeeded"
  result_text: string | null;
  handoff: Handoff | null;
  error: string | null;
  wheel: Wheel | null;
  // Cloud teammates push their work to a branch on the remote; the box fetches it into the worktree.
  remote_branch?: string | null;
  // Set when the run stopped at a usage or rate limit (status 'failed', error starting "limit:").
  // The work waits for the reset on the same teammate and model; it isn't the teammate's failure.
  limit?: LimitHit | null;
  // Set when the tool isn't signed in on the box (status 'failed', error starting "login:").
  // The work waits for a sign-in on the same teammate; it isn't the teammate's failure.
  login?: { message: string } | null;
}

export interface RunHandle {
  pid?: number;
  cancel(): void;
  done: Promise<RunResult>;
}

export interface Adapter {
  id: string;
  // Can a later run continue the same session (warm retry)?
  supportsResume: boolean;
  start(opts: StartOpts, onProgress: (p: Progress) => void): RunHandle;
}

// Teammates end with a fenced ```handoff JSON block. This pulls it out of any text.
export function parseHandoff(text: string | null | undefined): Handoff | null {
  if (!text) return null;
  const m = text.match(/```handoff\s*([\s\S]*?)```/) ?? text.match(/```json\s*(\{[\s\S]*?"did"[\s\S]*?\})\s*```/);
  if (!m) return null;
  try {
    const h = JSON.parse(m[1]);
    return {
      did: String(h.did ?? ''),
      evidence: String(h.evidence ?? ''),
      not_done: String(h.not_done ?? ''),
      unsure: String(h.unsure ?? ''),
      next: String(h.next ?? ''),
      review_wanted: Boolean(h.review_wanted),
      review_reason: h.review_reason ? String(h.review_reason) : undefined,
      follow_ups: Array.isArray(h.follow_ups) ? h.follow_ups : undefined,
      lesson: h.lesson ? String(h.lesson) : undefined,
    };
  } catch {
    return null;
  }
}
