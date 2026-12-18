// Clean stops and restarts. Anything that holds a resource registers a
// shutdown step; the engine calls requestRestart() when the box should come
// back fresh (exit code 75; the systemd unit restarts it on any exit).
import { log } from './engine/hq.ts';

export const RESTART_CODE = 75;

type Step = () => void | Promise<void>;
const steps: Step[] = [];
let stopping = false;

export function onShutdown(step: Step): void {
  steps.push(step);
}

export function isStopping(): boolean {
  return stopping;
}

export async function shutdown(code: number, reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('info', `shutting down: ${reason}`);
  // Never hang on the way out.
  const force = setTimeout(() => process.exit(code), 10_000);
  force.unref();
  for (const step of [...steps].reverse()) {
    try { await step(); } catch (err) { log('warn', 'shutdown step failed', err); }
  }
  process.exit(code);
}

export function requestRestart(reason = 'restart requested'): void {
  void shutdown(RESTART_CODE, reason);
}
