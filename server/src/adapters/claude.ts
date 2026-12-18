// Claude Code, headless. Every run pins the model and effort, loads the full
// settings (user, project, local: never --bare), and proves what actually
// loaded from the stream's init event. Anything weaker than asked for becomes a
// warning on "Ran as"; any refused step makes the run "unverified".
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { Adapter, StartOpts, Progress, RunResult, RunHandle } from './types.ts';
import { parseHandoff } from './types.ts';
import type { RanAs, Wheel } from '../types.ts';
import { runProc, teammateEnv, oneLine, describeInput, modelMatches, shellQuote } from './proc.ts';
import { detectLimit, limitError, detectLogin, loginError } from './limits.ts';
import type { LimitHit } from './limits.ts';
import { shareFile, sudoRefusal } from './runas.ts';
import type { RunAs } from './runas.ts';

export const DEFAULT_CLAUDE_PERMISSION_ARGS = ['--dangerously-skip-permissions'];
// Past this, the system text goes through a file instead of the command line.
const MAX_INLINE_SYSTEM = 60_000;

type Json = Record<string, unknown>;

// What a permission flag set should make the CLI report as its mode.
export function expectedPermissionMode(args: string[]): string {
  if (args.includes('--dangerously-skip-permissions')) return 'bypassPermissions';
  const i = args.indexOf('--permission-mode');
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return 'default';
}

// Reads Claude Code's stream-json output one line at a time. Pure, so it can
// be tested on recorded lines.
export class ClaudeStream {
  requestedModel: string;
  requestedEffort: string;
  expectedMode: string;
  sessionId: string | null = null;
  ranAs: RanAs | null = null;
  lastText = '';
  // Set when the CLI reports that a rate limit turned the request away (epoch ms, or 0 when it gave no time).
  limitRejectedAt: number | null = null;
  result: { text: string; isError: boolean; reason: string; cost: number | null; turns: number | null; denials: string[] } | null = null;
  // Tool calls started and not yet answered, with when they started. The CLI prints
  // nothing while a long command or a subagent works, which isn't the same as quiet.
  pendingTools = new Map<string, number>();

  constructor(requestedModel: string, requestedEffort: string, expectedMode: string) {
    this.requestedModel = requestedModel;
    this.requestedEffort = requestedEffort;
    this.expectedMode = expectedMode;
  }

  // Returns a progress update for the desk, or null for lines that carry none.
  push(line: string): Progress | null {
    let ev: Json;
    try { ev = JSON.parse(line) as Json; } catch { return { line: oneLine(line) }; }
    if (typeof ev.session_id === 'string' && ev.session_id) this.sessionId = ev.session_id;

    if (ev.type === 'system' && ev.subtype === 'init') {
      this.ranAs = this.readInit(ev);
      return { session_id: this.sessionId ?? undefined, ran_as: this.ranAs, line: `started on ${this.ranAs.model ?? 'unknown model'}` };
    }
    if (ev.type === 'user') {
      const content = (ev.message as Json | undefined)?.content;
      if (Array.isArray(content)) for (const c of content as Json[]) if (c?.type === 'tool_result' && typeof c.tool_use_id === 'string') this.pendingTools.delete(c.tool_use_id);
      return null;
    }
    if (ev.type === 'assistant') {
      const content = ((ev.message as Json | undefined)?.content ?? []) as Json[];
      let out: string | null = null;
      for (const c of content) {
        if (c.type === 'tool_use') {
          if (typeof c.id === 'string') this.pendingTools.set(c.id, Date.now());
          out = oneLine(`${String(c.name)} ${describeInput(c.input)}`);
        }
        else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
          this.lastText = c.text;
          out = oneLine(c.text);
        }
      }
      return out ? { line: out } : null;
    }
    if (ev.type === 'rate_limit_event') {
      const info = (ev.rate_limit_info ?? ev.info ?? ev) as Json;
      if (String(info.status ?? '').toLowerCase() === 'rejected') {
        const at = typeof info.resetsAt === 'number' ? info.resetsAt : typeof info.resets_at === 'number' ? info.resets_at : 0;
        this.limitRejectedAt = at > 0 ? (at < 1e12 ? at * 1000 : at) : 0;
        return { line: 'turned away by a usage limit' };
      }
      return null;
    }
    if (ev.type === 'result') {
      this.pendingTools.clear();
      const denials = Array.isArray(ev.permission_denials) ? (ev.permission_denials as unknown[]).map(denialText) : [];
      const text = typeof ev.result === 'string' ? ev.result : this.lastText;
      const subtype = String(ev.subtype ?? '');
      // Why it ended, in the CLI's words (an api_error can still say subtype "success").
      const reason = typeof ev.terminal_reason === 'string' && ev.terminal_reason !== 'completed' ? ev.terminal_reason : subtype !== 'success' ? subtype : '';
      this.result = {
        text,
        isError: Boolean(ev.is_error) || subtype !== 'success',
        reason,
        cost: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : null,
        turns: typeof ev.num_turns === 'number' ? ev.num_turns : null,
        denials,
      };
      return { line: this.result.isError ? `ended with an error${this.result.reason ? ` (${this.result.reason})` : ''}` : 'finished' };
    }
    return null;
  }

  private readInit(ev: Json): RanAs {
    const warnings: string[] = [];
    const model = typeof ev.model === 'string' ? ev.model : undefined;
    if (!model) warnings.push('The run did not report which model loaded');
    else if (!modelMatches(this.requestedModel, model)) warnings.push(`Asked for ${this.requestedModel} but ${model} loaded`);
    const mode = typeof ev.permissionMode === 'string' ? ev.permissionMode : undefined;
    if (mode && mode !== this.expectedMode) warnings.push(`Permission mode is ${mode}, expected ${this.expectedMode}`);
    const servers = Array.isArray(ev.mcp_servers)
      ? (ev.mcp_servers as Json[]).map(s => ({ name: String(s.name ?? '?'), status: String(s.status ?? 'unknown') }))
      : [];
    for (const s of servers) if (s.status !== 'connected') warnings.push(`MCP server ${s.name} is ${s.status}`);
    for (const key of ['plugin_errors', 'mcp_server_errors']) {
      const errs = ev[key];
      if (Array.isArray(errs) && errs.length) warnings.push(`${key.replace(/_/g, ' ')}: ${oneLine(errs.map(e => typeof e === 'string' ? e : JSON.stringify(e)).join('; '), 200)}`);
    }
    const reportedEffort = typeof ev.effort === 'string' ? ev.effort : typeof ev.effortLevel === 'string' ? ev.effortLevel : undefined;
    if (reportedEffort && reportedEffort !== this.requestedEffort) warnings.push(`Asked for ${this.requestedEffort} effort but ${reportedEffort} loaded`);
    const count = (v: unknown): number | undefined => (Array.isArray(v) ? v.length : undefined);
    return {
      model,
      effort: reportedEffort ?? this.requestedEffort,
      permission_mode: mode,
      tools: count(ev.tools),
      mcp_servers: servers,
      skills: count(ev.skills) ?? count(ev.slash_commands),
      setting_sources: 'user,project,local',
      cwd: typeof ev.cwd === 'string' ? ev.cwd : undefined,
      version: typeof ev.claude_code_version === 'string' ? ev.claude_code_version : undefined,
      warnings,
    };
  }

  // Is a tool call still working (started within `maxMs`)?
  working(now = Date.now(), maxMs = TOOL_ALIVE_MAX_MS): boolean {
    for (const at of this.pendingTools.values()) if (now - at < maxMs) return true;
    return false;
  }
}

// How long a single tool call may run with no output and still count as working
// (the longest Bash timeout the example settings allow). Past that, the box's quiet check decides.
const TOOL_ALIVE_MAX_MS = 2 * 3600_000;
const ALIVE_EVERY_MS = 60_000;

function denialText(d: unknown): string {
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object') {
    const o = d as Json;
    const what = describeInput(o.tool_input);
    return oneLine(`${String(o.tool_name ?? 'a step')}${what ? ` ${what}` : ''}`, 200);
  }
  return String(d);
}

export function claudeWheel(cwd: string, sessionId: string, runAs?: RunAs | null, bin = 'claude'): Wheel {
  // Through a runner, the session lives in the runner's own ~/.claude, so it opens as the runner.
  if (runAs) {
    const cmd = `cd ${shellQuote(cwd)} && ${shellQuote(bin)} --resume ${shellQuote(sessionId)}`;
    return { kind: 'command', label: 'Open in Claude Code', value: `sudo -u ${shellQuote(runAs.user)} -H bash -c ${shellQuote(cmd)}` };
  }
  return { kind: 'command', label: 'Open in Claude Code', value: `cd ${shellQuote(cwd)} && claude --resume ${shellQuote(sessionId)}` };
}

// Did this run stop at a usage or rate limit? Reads the result, the stream's
// rate-limit events and stderr; a finished run only counts when its whole reply is a limit notice.
export function claudeLimit(stream: ClaudeStream, out: { code: number | null; stderrTail: string }): LimitHit | null {
  const r = stream.result;
  const resetsAt = stream.limitRejectedAt || null;
  const errored = !r || r.isError || out.code !== 0;
  const texts = errored
    ? [r?.text ?? '', r?.reason ?? '', out.stderrTail, r ? '' : stream.lastText]
    : [r.text];
  for (const t of texts) {
    const hit = detectLimit(t, { errored, resetsAt });
    if (hit) return hit;
  }
  if (errored && stream.limitRejectedAt !== null) {
    return detectLimit('rate limit reached', { errored: true, resetsAt });
  }
  return null;
}

// Did this run fail because Claude isn't signed in on the box ("Invalid API key ·
// Please run /login", a 401, an expired OAuth token)? Only an errored run counts.
export function claudeLogin(stream: ClaudeStream, out: { code: number | null; stderrTail: string }): string | null {
  const r = stream.result;
  const errored = !r || r.isError || out.code !== 0;
  if (!errored) return null;
  return detectLogin(r?.text, { errored, short: true }) ?? detectLogin(r?.reason, { errored })
    ?? detectLogin(out.stderrTail, { errored }) ?? (r ? null : detectLogin(stream.lastText, { errored, short: true }));
}

export const claudeAdapter: Adapter = {
  id: 'claude',
  supportsResume: true,
  start(o: StartOpts, onProgress: (p: Progress) => void): RunHandle {
    const t = o.teammate;
    const permissionArgs = t.permission_args ?? DEFAULT_CLAUDE_PERMISSION_ARGS;
    const args = [
      '-p',
      '--model', o.model,
      '--effort', o.effort,
      '--output-format', 'stream-json', '--verbose',
      '--setting-sources', 'user,project,local',
    ];
    if (o.system) {
      if (o.system.length > MAX_INLINE_SYSTEM) {
        const file = join(dirname(o.logPath), 'system.md');
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, o.system);
        if (o.runAs) shareFile(file, o.runnerGid ?? null);
        args.push('--append-system-prompt-file', file);
      } else args.push('--append-system-prompt', o.system);
    }
    if (o.resumeSessionId) args.push('--resume', o.resumeSessionId);
    args.push(...permissionArgs, ...(t.args ?? []));
    // --mcp-config takes a list, so it goes last where nothing can be mistaken for another entry.
    if (o.mcpConfigPath) args.push('--mcp-config', o.mcpConfigPath);

    const cwd = o.cwd ?? process.cwd();
    const stream = new ClaudeStream(o.model, o.effort, expectedPermissionMode(permissionArgs));
    let wheelSent = false;
    const proc = runProc({
      bin: t.bin ?? 'claude',
      args,
      cwd,
      env: teammateEnv(t, { CLAUDE_CODE_EFFORT_LEVEL: o.effort }),
      stdin: o.prompt,
      logPath: o.logPath,
      wallClockMs: o.wallClockMs,
      runAs: o.runAs,
      onLine: line => {
        const p = stream.push(line);
        if (!p) return;
        if (!wheelSent && stream.sessionId) {
          p.wheel = claudeWheel(cwd, stream.sessionId, o.runAs, t.bin);
          p.session_id = stream.sessionId;
          wheelSent = true;
        }
        onProgress(p);
      },
    });

    // A long command or subagent prints nothing until it ends: say the run is alive meanwhile.
    const alive = setInterval(() => { if (stream.working()) onProgress({}); }, ALIVE_EVERY_MS);
    alive.unref();
    const done = proc.done.then((out): RunResult => {
      clearInterval(alive);
      const r = stream.result;
      const sessionId = stream.sessionId ?? o.resumeSessionId ?? null;
      const base: RunResult = {
        status: 'failed',
        session_id: sessionId,
        ran_as: stream.ranAs,
        cost_usd: r?.cost ?? null,
        turns: r?.turns ?? null,
        denials: r?.denials ?? [],
        result_text: r?.text ?? (stream.lastText || null),
        handoff: parseHandoff(r?.text ?? stream.lastText),
        error: null,
        wheel: sessionId ? claudeWheel(cwd, sessionId, o.runAs, t.bin) : null,
      };
      if (out.spawnError) return { ...base, error: `Could not start ${o.runAs ? o.runAs.sudo : t.bin ?? 'claude'}: ${out.spawnError}` };
      // sudo turned it away before Claude started: held like a missing sign-in, never the teammate's failure.
      const refused = o.runAs && !stream.ranAs && !r && !out.cancelled ? sudoRefusal(out.stderrTail) : null;
      if (refused) return { ...base, error: loginError(refused), login: { message: refused } };
      if (out.cancelled) return { ...base, status: 'cancelled', error: 'stopped by the box' };
      if (out.timedOut) {
        const where = stream.lastText ? oneLine(stream.lastText, 300) : 'no output yet';
        return { ...base, status: 'timeout', error: `Unfinished after ${Math.round(o.wallClockMs / 60000)} min; here's where I stopped: ${where}` };
      }
      const limit = claudeLimit(stream, out);
      if (limit) return { ...base, status: 'failed', error: limitError(limit), limit };
      const login = claudeLogin(stream, out);
      if (login) return { ...base, status: 'failed', error: loginError(login), login: { message: login } };
      if (!r) {
        const why = out.code === 0 ? 'ended without a result' : `exited with code ${out.code ?? out.signal}`;
        return { ...base, error: `${why}${out.stderrTail.trim() ? `: ${out.stderrTail.trim().slice(-1500)}` : ''}` };
      }
      if (r.denials.length) return { ...base, status: 'unverified', error: `${r.denials.length} step(s) were refused` };
      if (r.isError) return { ...base, error: `ended with an error${r.reason ? ` (${r.reason})` : ''}: ${oneLine(r.text ?? '', 500)}` };
      return { ...base, status: 'succeeded' };
    });

    return { pid: proc.child.pid, cancel: proc.cancel, done };
  },
};
