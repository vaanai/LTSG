// Grok Build cloud agents: a teammate with its own VM, desktop and browser.
// The box starts an agent through the API, polls it until it ends, and reads
// the handoff from its final message. Warm retries are follow-ups to the same
// agent.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Adapter, StartOpts, Progress, RunResult, RunHandle } from './types.ts';
import { parseHandoff } from './types.ts';
import type { RanAs, Wheel } from '../types.ts';
import { oneLine, modelMatches } from './proc.ts';

type Json = Record<string, unknown>;
type FetchFn = typeof fetch;

export const GROK_CLOUD_UNVERIFIED = 'Grok cloud agent API shapes not yet verified on a live run';

// ---------------------------------------------------------------------------
// THE HTTP SHAPES. Taken from the docs (docs.grok.com/build/agents-window/
// cloud-agent/api/endpoints) but never tried on a live account. If the first
// live test disagrees, this block is the only place to fix.
const API = {
  create: (base: string) => ({ method: 'POST', url: `${base}/v1/agents` }),
  followup: (base: string, id: string) => ({ method: 'POST', url: `${base}/v1/agents/${encodeURIComponent(id)}/followup` }),
  get: (base: string, id: string) => ({ method: 'GET', url: `${base}/v1/agents/${encodeURIComponent(id)}` }),
  stop: (base: string, id: string) => ({ method: 'POST', url: `${base}/v1/agents/${encodeURIComponent(id)}/stop` }),
  createBody: (o: { text: string; model: string; effort: string; repository: string | null; ref: string }) => ({
    prompt: { text: o.text },
    model: { id: o.model, params: { effort: o.effort } },
    ...(o.repository ? { source: { repository: o.repository, ref: o.ref } } : {}),
  }),
  followupBody: (text: string) => ({ prompt: { text } }),
  // Reading an agent object
  id: (a: Json) => str(a.id) ?? str(a.agent_id) ?? str(a.agentId),
  status: (a: Json) => (str(a.status) ?? str(a.state) ?? '').toUpperCase(),
  model: (a: Json) => str((a.model as Json | undefined)?.id) ?? str(a.model),
  url: (a: Json) => str(a.url) ?? str(a.web_url) ?? str((a.target as Json | undefined)?.url),
  branch: (a: Json) => str((a.target as Json | undefined)?.branchName) ?? str(a.branch) ?? str(a.branch_name),
  text: (a: Json) => str(a.result) ?? str(a.summary) ?? str(a.output) ?? str(a.final_message) ?? str((a.last_message as Json | undefined)?.text),
  cost: (a: Json) => (typeof a.cost_usd === 'number' ? a.cost_usd : typeof (a.usage as Json | undefined)?.cost_usd === 'number' ? (a.usage as Json).cost_usd as number : null),
  done: ['FINISHED', 'COMPLETED', 'SUCCEEDED', 'DONE'],
  failed: ['FAILED', 'ERROR', 'ERRORED', 'EXPIRED', 'CANCELLED', 'CANCELED', 'STOPPED'],
};
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export interface GrokCloudDeps {
  apiKey: string | null;
  apiBase: string;
  fetch?: FetchFn;
  pollMs?: number;
}

export function createGrokCloudAdapter(deps: GrokCloudDeps): Adapter {
  const doFetch = deps.fetch ?? fetch;
  const pollMs = deps.pollMs ?? 15_000;
  const base = deps.apiBase.replace(/\/+$/, '');

  async function call(spec: { method: string; url: string }, body?: unknown): Promise<Json> {
    const res = await doFetch(spec.url, {
      method: spec.method,
      headers: { Authorization: `Bearer ${deps.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Grok API ${spec.method} ${new URL(spec.url).pathname} answered ${res.status}: ${oneLine(text, 300)}`);
    try { return (text ? JSON.parse(text) : {}) as Json; } catch { return { raw: text }; }
  }

  return {
    id: 'grok-cloud',
    supportsResume: true,
    start(o: StartOpts, onProgress: (p: Progress) => void): RunHandle {
      let cancelled = false;
      let agentId: string | null = o.resumeSessionId ?? null;
      let wake: (() => void) | null = null;
      const log = (what: string, data: unknown): void => {
        try {
          mkdirSync(dirname(o.logPath), { recursive: true });
          appendFileSync(o.logPath, JSON.stringify({ ts: new Date().toISOString(), what, data }) + '\n');
        } catch { /* logging never breaks a run */ }
      };
      const sleep = (ms: number): Promise<void> => new Promise(r => {
        const t = setTimeout(r, ms);
        wake = () => { clearTimeout(t); r(); };
      });
      const wheelFor = (id: string, a: Json | null): Wheel => ({
        kind: 'url', label: 'Open the Grok agent',
        value: (a && API.url(a)) ?? (o.teammate.agent_url ?? 'https://grok.com/build/agents/{id}').replace('{id}', encodeURIComponent(id)),
      });
      const ranAs = (a: Json | null): RanAs => {
        const model = a ? API.model(a) : undefined;
        const warnings = [GROK_CLOUD_UNVERIFIED];
        if (model && !modelMatches(o.model, model)) warnings.push(`Asked for ${o.model} but ${model} loaded`);
        return { model: model ?? o.model, effort: o.effort, warnings };
      };

      const run = async (): Promise<RunResult> => {
        const empty: RunResult = {
          status: 'failed', session_id: agentId, ran_as: null, cost_usd: null, turns: null, denials: [],
          result_text: null, handoff: null, error: null, wheel: null,
        };
        if (!deps.apiKey) return { ...empty, error: 'GROK_API_KEY is not set, so the box cannot start Grok cloud agents' };
        const text = o.system ? `${o.system}\n\n---\n\n${o.prompt}` : o.prompt;
        let agent: Json;
        if (agentId) {
          agent = await call(API.followup(base, agentId), API.followupBody(text));
        } else {
          agent = await call(API.create(base), API.createBody({ text, model: o.model, effort: o.effort, repository: o.repoUrl ?? null, ref: o.baseRef ?? o.project.default_branch }));
          agentId = API.id(agent) ?? null;
          if (!agentId) return { ...empty, error: `Grok API did not return an agent id: ${oneLine(JSON.stringify(agent), 300)}` };
        }
        log('started', agent);
        onProgress({ session_id: agentId, ran_as: ranAs(agent), wheel: wheelFor(agentId, agent), line: 'cloud agent started' });

        const deadline = Date.now() + o.wallClockMs;
        let lastStatus = '';
        while (!cancelled) {
          if (Date.now() > deadline) {
            try { await call(API.stop(base, agentId)); } catch { /* best effort */ }
            return { ...empty, session_id: agentId, ran_as: ranAs(agent), wheel: wheelFor(agentId, agent), status: 'timeout', error: `Unfinished after ${Math.round(o.wallClockMs / 60000)} min; the agent was stopped where it was` };
          }
          await sleep(pollMs);
          if (cancelled) break;
          try { agent = await call(API.get(base, agentId)); } catch (err) { log('poll failed', String(err)); continue; }
          const status = API.status(agent);
          // Every answer counts as a sign of life, so a long run with no change of status isn't taken for a quiet one.
          if (status !== lastStatus) { lastStatus = status; log('status', agent); onProgress({ line: `cloud agent ${status.toLowerCase() || 'working'}` }); }
          else onProgress({});
          if (API.done.includes(status) || API.failed.includes(status)) {
            const final = API.text(agent) ?? null;
            const r: RunResult = {
              ...empty, session_id: agentId, ran_as: ranAs(agent), cost_usd: API.cost(agent), result_text: final,
              handoff: parseHandoff(final), wheel: wheelFor(agentId, agent), remote_branch: API.branch(agent) ?? null,
            };
            return API.done.includes(status) ? { ...r, status: 'succeeded' } : { ...r, error: `the cloud agent ended ${status.toLowerCase()}${final ? `: ${oneLine(final, 300)}` : ''}` };
          }
        }
        try { if (agentId) await call(API.stop(base, agentId)); } catch { /* best effort */ }
        return { ...empty, session_id: agentId, status: 'cancelled', error: 'stopped by the box' };
      };

      const done = run().catch((err: unknown): RunResult => ({
        status: 'failed', session_id: agentId, ran_as: null, cost_usd: null, turns: null, denials: [], result_text: null,
        handoff: null, error: err instanceof Error ? err.message : String(err), wheel: null,
      }));
      return { cancel: () => { cancelled = true; wake?.(); }, done };
    },
  };
}
