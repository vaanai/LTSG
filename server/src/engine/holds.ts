// Things that make work wait without anyone failing: a teammate's usage limit
// and a project whose repo isn't where the settings say. Both are plain facts
// read from the store, so the views and the engine see the same thing.
import { existsSync } from 'node:fs';
import type { Hq } from './hq.ts';
import type { Project } from '../types.ts';
import type { TeammateConfig } from '../config.ts';
import { clockWords } from '../adapters/limits.ts';
import { teammate } from './util.ts';
import * as git from './git.ts';
import { runAsFor } from '../adapters/runas.ts';

// When a teammate's usage limit resets, if it's still in force.
export function heldUntil(hq: Hq, teammateId: string | null | undefined, now = Date.now()): string | null {
  if (!teammateId) return null;
  const v = hq.store.getKv(`limit:${teammateId}`);
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > now ? v : null;
}

// "Claude" for Claude Code teammates, the teammate's own name otherwise.
export function limitOwner(t: TeammateConfig | undefined, id: string): string {
  if (!t) return id;
  return t.adapter === 'claude' || t.vendor === 'anthropic' ? 'Claude' : t.name;
}

// The plain words the desk shows: "Claude limit (resets 3:00 PM)".
export function limitWords(hq: Hq, teammateId: string, until: string): string {
  const t = teammate(hq.settings, teammateId);
  return `${limitOwner(t, teammateId)} limit (resets ${clockWords(until, hq.settings.timezone)})`;
}

// A teammate whose tool isn't signed in on the box: its work waits (same
// teammate, same model) and one item is let through every so often to see
// whether someone signed in. Stored as JSON under "login:<teammate>".
export interface LoginHold { since: string; recheck_at: string; message: string }

export function loginHold(hq: Hq, teammateId: string | null | undefined): LoginHold | null {
  if (!teammateId) return null;
  const v = hq.store.getKv(`login:${teammateId}`);
  if (!v) return null;
  try {
    const h = JSON.parse(v) as LoginHold;
    return h && typeof h.since === 'string' ? h : null;
  } catch { return null; }
}

// "Claude needs signing in on the box".
export function loginWords(hq: Hq, teammateId: string): string {
  return `${limitOwner(teammate(hq.settings, teammateId), teammateId)} needs signing in on the box`;
}

// What to tell him, once: which login and how to fix it. `runner` is the user the
// teammate runs as, when that isn't the box's own.
export function loginAdvice(t: TeammateConfig | undefined, id: string, runner?: string | null): string {
  const who = limitOwner(t, id);
  if (t?.adapter === 'claude' && runner) return `${who} isn't signed in on the box for ${runner}. Run \`sudo -iu ${runner} ${t.bin ?? 'claude'} setup-token\` and put the token in .env as CLAUDE_CODE_OAUTH_TOKEN.`;
  if (t?.adapter === 'claude') return `${who} isn't signed in on the box. Run \`${t.bin ?? 'claude'} setup-token\` as the hq user.`;
  return `${who} isn't signed in on the box. Sign it in as the ${runner ?? 'hq'} user.`;
}

// Teammates that run as another user wait while the box can't start them as that
// user (sudo turned it away). Stored as JSON under "runner:<user>".
export interface RunnerHold { since: string; recheck_at: string; message: string }

export function runnerHoldFor(hq: Hq, user: string): RunnerHold | null {
  const v = hq.store.getKv(`runner:${user}`);
  if (!v) return null;
  try {
    const h = JSON.parse(v) as RunnerHold;
    return h && typeof h.since === 'string' ? h : null;
  } catch { return null; }
}

export function runnerHold(hq: Hq, teammateId: string | null | undefined): RunnerHold | null {
  const t = teammateId ? teammate(hq.settings, teammateId) : undefined;
  const r = t ? runAsFor(hq.settings, t) : null;
  return r ? runnerHoldFor(hq, r.user) : null;
}

// "the box can't start Claude as hq-runner".
export function runnerWords(hq: Hq, teammateId: string): string {
  const t = teammate(hq.settings, teammateId);
  return `the box can't start ${t?.name ?? teammateId} as ${t ? runAsFor(hq.settings, t)?.user ?? 'its user' : 'its user'} yet`;
}

// Code work needs the project's repo; a path that isn't a repo holds it.
export function repoMissing(project: Project | null | undefined): boolean {
  if (!project?.repo_path) return false;
  return !existsSync(project.repo_path) || !git.isRepo(project.repo_path);
}

export const codeKind = (kind: string): boolean => kind === 'change' || kind === 'hunt';
