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

// Code work needs the project's repo; a path that isn't a repo holds it.
export function repoMissing(project: Project | null | undefined): boolean {
  if (!project?.repo_path) return false;
  return !existsSync(project.repo_path) || !git.isRepo(project.repo_path);
}

export const codeKind = (kind: string): boolean => kind === 'change' || kind === 'hunt';
