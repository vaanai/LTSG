// Grok Build's CLI on the box (`grok -p`). Its streaming format hasn't been
// checked on a live run yet, so everything here reads defensively: JSON lines
// where it finds them, raw lines as progress otherwise, and a warning on
// "Ran as" until a real init line has been recognized.
import type { Adapter, StartOpts, Progress, RunResult, RunHandle } from './types.ts';
import { parseHandoff } from './types.ts';
import type { RanAs } from '../types.ts';
import { runProc, teammateEnv, oneLine, describeInput, modelMatches, shellQuote } from './proc.ts';
import { loginError } from './limits.ts';
import { sudoRefusal } from './runas.ts';

export const DEFAULT_GROK_PERMISSION_ARGS = ['--always-approve'];
export const GROK_UNVERIFIED = 'Grok CLI output format not yet verified on a live run';

type Json = Record<string, unknown>;

const pickStr = (o: Json, keys: string[]): string | undefined => {
  for (const k of keys) if (typeof o[k] === 'string' && o[k]) return o[k] as string;
  return undefined;
};
const pickNum = (o: Json, keys: string[]): number | undefined => {
  for (const k of keys) if (typeof o[k] === 'number') return o[k] as number;
  return undefined;
};

export class GrokStream {
  requestedModel: string;
  requestedEffort: string;
  sessionId: string | null = null;
  model: string | undefined;
  initSeen = false;
  cost: number | null = null;
  turns: number | null = null;
  finalText: string | null = null;
  texts: string[] = [];
  isError = false;
  denials: string[] = [];

  constructor(model: string, effort: string) {
    this.requestedModel = model;
    this.requestedEffort = effort;
  }

  push(line: string): Progress | null {
    let ev: Json;
    try { ev = JSON.parse(line) as Json; } catch { return { line: oneLine(line) }; }
    if (!ev || typeof ev !== 'object') return null;
    const sid = pickStr(ev, ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'agent_id', 'agentId']);
    if (sid) this.sessionId = sid;
    const model = pickStr(ev, ['model', 'model_id', 'modelId']);
    if (model) this.model = model;
    const type = String(ev.type ?? ev.event ?? '');
    const subtype = String(ev.subtype ?? '');

    if (type === 'init' || subtype === 'init' || (model && sid && !this.initSeen)) {
      this.initSeen = true;
      return { session_id: this.sessionId ?? undefined, ran_as: this.ranAs(), line: `started on ${this.model ?? 'unknown model'}` };
    }
    const cost = pickNum(ev, ['total_cost_usd', 'cost_usd', 'cost']);
    if (cost !== undefined) this.cost = cost;
    const turns = pickNum(ev, ['num_turns', 'turns']);
    if (turns !== undefined) this.turns = turns;
    if (Array.isArray(ev.permission_denials)) this.denials = (ev.permission_denials as unknown[]).map(d => oneLine(typeof d === 'string' ? d : JSON.stringify(d), 200));

    if (['result', 'final', 'done', 'complete', 'completed'].includes(type)) {
      this.finalText = pickStr(ev, ['result', 'text', 'content', 'message', 'output']) ?? this.texts.join('');
      this.isError = Boolean(ev.is_error ?? ev.error);
      return { line: this.isError ? 'ended with an error' : 'finished' };
    }
    if (type.includes('tool')) {
      const name = pickStr(ev, ['name', 'tool', 'tool_name']) ?? 'tool';
      return { line: oneLine(`${name} ${describeInput(ev.input ?? ev.args ?? ev.arguments)}`) };
    }
    const text = pickStr(ev, ['text', 'delta', 'content']);
    if (text) {
      this.texts.push(text);
      return text.trim() ? { line: oneLine(text) } : null;
    }
    return null;
  }

  ranAs(): RanAs {
    const warnings: string[] = [];
    if (!this.initSeen) warnings.push(GROK_UNVERIFIED);
    if (this.model && !modelMatches(this.requestedModel, this.model)) warnings.push(`Asked for ${this.requestedModel} but ${this.model} loaded`);
    return { model: this.model, effort: this.requestedEffort, warnings };
  }

  text(): string | null {
    return this.finalText ?? (this.texts.length ? this.texts.join('') : null);
  }
}

export const grokCliAdapter: Adapter = {
  id: 'grok-cli',
  supportsResume: true,
  start(o: StartOpts, onProgress: (p: Progress) => void): RunHandle {
    const t = o.teammate;
    // The CLI has no documented way to add to its system prompt, so the
    // company text leads the prompt. UNVERIFIED: --resume for warm retries.
    const args = ['-p', '-m', o.model, '--effort', o.effort, '--output-format', 'streaming-json'];
    if (o.resumeSessionId) args.push('--resume', o.resumeSessionId);
    args.push(...(t.permission_args ?? DEFAULT_GROK_PERMISSION_ARGS), ...(t.args ?? []));
    const cwd = o.cwd ?? process.cwd();
    const stream = new GrokStream(o.model, o.effort);
    const proc = runProc({
      bin: t.bin ?? 'grok',
      args,
      cwd,
      env: teammateEnv(t),
      stdin: o.system ? `${o.system}\n\n---\n\n${o.prompt}` : o.prompt,
      logPath: o.logPath,
      wallClockMs: o.wallClockMs,
      runAs: o.runAs,
      onLine: line => { const p = stream.push(line); if (p) onProgress(p); },
    });
    const done = proc.done.then((out): RunResult => {
      const text = stream.text();
      const base: RunResult = {
        status: 'failed', session_id: stream.sessionId ?? o.resumeSessionId ?? null, ran_as: stream.ranAs(),
        cost_usd: stream.cost, turns: stream.turns, denials: stream.denials, result_text: text,
        handoff: parseHandoff(text), error: null,
        wheel: { kind: 'command', label: 'Open the run log', value: `less ${shellQuote(o.logPath)}` },
      };
      if (out.spawnError) return { ...base, error: `Could not start ${o.runAs ? o.runAs.sudo : t.bin ?? 'grok'}: ${out.spawnError}` };
      // sudo turned it away before Grok started: held like a missing sign-in, never the teammate's failure.
      const refused = o.runAs && !stream.initSeen && !text && !out.cancelled ? sudoRefusal(out.stderrTail) : null;
      if (refused) return { ...base, error: loginError(refused), login: { message: refused } };
      if (out.cancelled) return { ...base, status: 'cancelled', error: 'stopped by the box' };
      if (out.timedOut) return { ...base, status: 'timeout', error: `Unfinished after ${Math.round(o.wallClockMs / 60000)} min; here's where I stopped: ${oneLine(text ?? 'no output yet', 300)}` };
      if (out.code !== 0) return { ...base, error: `exited with code ${out.code ?? out.signal}: ${out.stderrTail.trim().slice(-1500)}` };
      if (stream.denials.length) return { ...base, status: 'unverified', error: `${stream.denials.length} step(s) were refused` };
      if (stream.isError) return { ...base, error: oneLine(text ?? 'ended with an error', 500) };
      if (!text) return { ...base, error: 'ended without any output the box could read' };
      return { ...base, status: 'succeeded' };
    });
    return { pid: proc.child.pid, cancel: proc.cancel, done };
  },
};
