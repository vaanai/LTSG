// The desk's live feed. Every event the box saves is pushed here as
// `event: hq`. A reconnecting desk sends Last-Event-ID (or ?after_id) and
// gets what it missed from the store first.
import type { Hq } from '../engine/hq.ts';
import type { HqEvent } from '../types.ts';
import type { Ctx } from './router.ts';

const REPLAY_MAX = 500;
const MAX_BUFFERED = 1024 * 1024; // a desk this far behind is gone; drop it and let it reconnect

export const sseOptions = { pingMs: 25_000 };

export function streamHandler(hq: Hq, ctx: Ctx): undefined {
  const { req, res } = ctx;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  req.socket.setKeepAlive(true);
  req.socket.setNoDelay(true);
  res.write('retry: 3000\n\n');

  const write = (ev: HqEvent): void => {
    if (res.writableEnded || res.destroyed) return;
    if (res.writableLength > MAX_BUFFERED) { res.destroy(); return; }
    res.write(`id: ${ev.id}\nevent: hq\ndata: ${JSON.stringify(ev)}\n\n`);
  };

  // Replay and subscribe in the same tick: the store and bus are synchronous,
  // so nothing can slip in between.
  const after = Number(req.headers['last-event-id'] ?? ctx.query.get('after_id') ?? NaN);
  if (Number.isInteger(after) && after >= 0) {
    for (const ev of hq.store.listEvents({ after_id: after, limit: REPLAY_MAX }).reverse()) write(ev);
  }
  const off = hq.bus.on(write);
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, sseOptions.pingMs);

  const close = (): void => { clearInterval(ping); off(); };
  req.on('close', close);
  res.on('close', close);
  return undefined;
}
