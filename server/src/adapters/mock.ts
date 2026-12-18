// The practice teammate: behaves like a real one (an init with "Ran as",
// progress lines, a commit in its worktree, a proper handoff) without spending
// anything. For trying the desk and for tests. Words in the prompt steer it:
//   mock:fail      the run fails
//   mock:deny      a step is refused, so the run is unverified
//   mock:review    asks for a review in its handoff
//   mock:followup  files a follow-up in its handoff
//   mock:question  answers without changing any code
//   mock:limit     the first run in a session stops at a usage limit
//                  (resets after HQ_MOCK_LIMIT_RESET_MS, default an hour)
//   mock:login     the first run in a session fails because "Claude" isn't signed in
// As the planner asked to pick a project, it picks the one whose brief says "(pick me)".
// With a `run_as` of its own, it makes its commit as that user through sudo, the
// way a real CLI teammate runs through the runner.
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Adapter, StartOpts, Progress, RunResult, RunHandle } from './types.ts';
import { parseHandoff } from './types.ts';
import type { RanAs } from '../types.ts';
import { shellQuote, teammateEnv } from './proc.ts';
import { limitError, loginError } from './limits.ts';
import { asRunner, sudoRefusal } from './runas.ts';
import type { RunAs } from './runas.ts';

// Session id -> the prompt that started it, so a warm retry keeps its steering words.
const sessions = new Map<string, string>();
// Sessions that already hit their practice limit (or sign-in failure) once.
const limited = new Set<string>();
const signedOut = new Set<string>();

function git(cwd: string, args: string[], runAs?: RunAs | null, env?: NodeJS.ProcessEnv): Promise<string> {
  const c = runAs ? asRunner(runAs, 'git', args, env ?? process.env) : { bin: 'git', args, env: undefined };
  return new Promise((res, rej) => execFile(c.bin, c.args, { cwd, env: c.env }, (err, out, errOut) => (err ? rej(new Error(errOut || err.message)) : res(out))));
}

function block(tag: string, obj: unknown): string {
  return `\n\n\`\`\`${tag}\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
}

export const mockAdapter: Adapter = {
  id: 'mock',
  supportsResume: true,
  start(o: StartOpts, onProgress: (p: Progress) => void): RunHandle {
    const delay = Math.max(0, Number(process.env.HQ_MOCK_DELAY_MS ?? 2500));
    const sessionId = o.resumeSessionId ?? `mock-${randomBytes(6).toString('hex')}`;
    const steering = (sessions.get(sessionId) ?? '') + '\n' + o.prompt;
    if (!sessions.has(sessionId)) sessions.set(sessionId, o.prompt);
    const has = (w: string): boolean => steering.includes(`mock:${w}`);
    const role = o.run.role;
    let cancelled = false;
    let wake: (() => void) | null = null;

    const log = (obj: unknown): void => {
      try { mkdirSync(dirname(o.logPath), { recursive: true }); appendFileSync(o.logPath, JSON.stringify(obj) + '\n'); } catch { /* fine */ }
    };
    const step = (ms: number): Promise<void> => new Promise(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
    const ranAs: RanAs = { model: o.model, effort: o.effort, permission_mode: 'practice', tools: 0, mcp_servers: [], skills: 0, setting_sources: 'user,project,local', cwd: o.cwd ?? undefined, version: 'mock', warnings: [] };
    const wheel = { kind: 'command' as const, label: 'Open the practice log', value: `cat ${shellQuote(o.logPath)}` };

    const run = async (): Promise<RunResult> => {
      const result = (status: RunResult['status'], text: string | null, extra: Partial<RunResult> = {}): RunResult => ({
        status, session_id: sessionId, ran_as: ranAs, cost_usd: 0, turns: 3, denials: [], result_text: text,
        handoff: parseHandoff(text), error: null, wheel, ...extra,
      });
      log({ type: 'init', session_id: sessionId, model: o.model, effort: o.effort, role, resumed: !!o.resumeSessionId });
      onProgress({ session_id: sessionId, ran_as: ranAs, wheel, line: `practice run started on ${o.model}` });
      const lines = role === 'reviewer' ? ['reading the diff', 'running the checks again'] : ['reading the repo', 'thinking it through', 'making the change'];
      for (const line of lines) {
        await step(delay / (lines.length + 1));
        if (cancelled) return result('cancelled', null, { error: 'stopped by the box' });
        log({ type: 'progress', line });
        onProgress({ line });
      }

      if (role === 'reviewer') {
        const verdict = has('concerns')
          ? { verdict: 'concerns', summary: 'Practice reviewer has a concern.', concerns: ['The practice change has no test.'] }
          : { verdict: 'looks_good', summary: 'Practice reviewer: the change does what the handoff says.', concerns: [] };
        return result('succeeded', `Looked it over.${block('verdict', verdict)}`);
      }
      if (role === 'planner' && o.prompt.includes('# Weekly look at who does what')) {
        // The practice weekly look: proposes what the prompt's record shows, in the shape the box reads.
        const routing = {
          summary: 'Practice look: the practice teammate did all the work this week.',
          changes: [{ kind: 'change', teammate: o.teammate.id, model: o.model, effort: 'high', why: 'practice: it merged everything it was given' }],
          guidance: 'Practice guidance: keep code changes with the practice teammate at high effort.',
        };
        return result('succeeded', `Here's what I'd change.${block('routing', routing)}`);
      }
      if (role === 'planner') {
        const pick = o.prompt.includes('## Which project') ? o.prompt.match(/^- ([\w-]+) \(.*\(pick me\)/m)?.[1] : undefined;
        const plan = {
          kind: 'change', summary: 'Practice plan: one piece for the practice teammate.',
          pieces: [{ title: o.item.title, teammate: o.teammate.id, model: o.model, effort: o.effort, brief: o.item.body, done_when: 'the checks pass', risks: [] }],
          ...(pick ? { project_id: pick, project_why: 'practice: the ask said so' } : {}),
        };
        return result('succeeded', `Here's the plan.${block('plan', plan)}`);
      }
      if (has('limit') && !limited.has(sessionId)) {
        limited.add(sessionId);
        const resetMs = Math.max(0, Number(process.env.HQ_MOCK_LIMIT_RESET_MS ?? 3600_000));
        const limit = { message: 'Claude AI usage limit reached (practice)', resets_at: new Date(Date.now() + resetMs).toISOString(), parsed: true };
        return result('failed', limit.message, { error: limitError(limit), limit });
      }
      if (has('login') && !signedOut.has(sessionId)) {
        signedOut.add(sessionId);
        const message = 'Invalid API key · Please run /login (practice)';
        return result('failed', message, { error: loginError(message), login: { message } });
      }
      if (has('fail')) return result('failed', 'I could not get this to work (practice failure).', { error: 'practice failure (mock:fail)' });

      const question = has('question');
      let committed = false;
      if ((role === 'builder' || role === 'retry') && !question && o.cwd && existsSync(join(o.cwd, '.git'))) {
        appendFileSync(join(o.cwd, 'MOCK_NOTES.md'), `- #${o.item.id} ${o.item.title} (run ${o.run.id}, ${o.model}/${o.effort})\n`);
        const env = o.runAs ? teammateEnv(o.teammate) : undefined;
        try {
          await git(o.cwd, ['add', 'MOCK_NOTES.md'], o.runAs, env);
          await git(o.cwd, ['-c', 'user.name=Practice teammate', '-c', 'user.email=mock@hq.local', 'commit', '-q', '-m', `Practice change for #${o.item.id}`], o.runAs, env);
        } catch (err) {
          // sudo turned it away: held like a missing sign-in, never the teammate's failure.
          const refused = o.runAs ? sudoRefusal(err instanceof Error ? err.message : String(err)) : null;
          if (refused) return result('failed', null, { error: loginError(refused), login: { message: refused } });
          throw err;
        }
        committed = true;
      }
      const handoff = {
        did: question ? 'No code change needed: answered the question (practice answer: 42).' : committed ? `Added a line about #${o.item.id} to MOCK_NOTES.md.` : `Looked into #${o.item.id} (practice).`,
        evidence: committed ? 'git log shows the commit' : 'practice run',
        not_done: 'nothing',
        unsure: has('review') ? 'whether the wording is right' : 'nothing',
        next: 'merge it',
        review_wanted: has('review'),
        review_reason: has('review') ? 'practice: asked for a second look' : undefined,
        follow_ups: has('followup') ? [{ title: `Follow-up from #${o.item.id}`, body: 'Practice follow-up filed by the practice teammate.' }] : undefined,
        lesson: has('followup') ? 'Practice lesson: follow-ups get filed from handoffs.' : undefined,
      };
      const text = `${handoff.did}${block('handoff', handoff)}`;
      if (has('deny')) return result('unverified', text, { denials: ['Bash rm -rf build (practice refusal)'], error: '1 step(s) were refused' });
      return result('succeeded', text);
    };

    const done = run().catch((err: unknown): RunResult => ({
      status: 'failed', session_id: sessionId, ran_as: ranAs, cost_usd: 0, turns: 0, denials: [], result_text: null,
      handoff: null, error: err instanceof Error ? err.message : String(err), wheel,
    }));
    return { cancel: () => { cancelled = true; wake?.(); }, done };
  },
};
