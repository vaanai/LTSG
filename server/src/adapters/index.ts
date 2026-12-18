// Which adapter runs which teammate. Pull teammates (Duet, Muse) have none:
// the box never starts them; their work waits on the board until they claim it
// through the team tools and finish it with a handoff.
import type { Adapter } from './types.ts';
import type { Secrets } from '../config.ts';
import { claudeAdapter } from './claude.ts';
import { grokCliAdapter } from './grok-cli.ts';
import { createGrokCloudAdapter } from './grok-cloud.ts';
import { mockAdapter } from './mock.ts';

export interface AdapterDeps {
  secrets: Pick<Secrets, 'grokApiKey' | 'grokApiBase'>;
  fetch?: typeof fetch;
  grokPollMs?: number;
}

export function getAdapter(id: string, deps: AdapterDeps): Adapter | null {
  switch (id) {
    case 'claude': return claudeAdapter;
    case 'grok-cli': return grokCliAdapter;
    case 'grok-cloud': return createGrokCloudAdapter({ apiKey: deps.secrets.grokApiKey, apiBase: deps.secrets.grokApiBase, fetch: deps.fetch, pollMs: deps.grokPollMs });
    case 'mock': return mockAdapter;
    default: return null; // 'pull' and anything unknown
  }
}
