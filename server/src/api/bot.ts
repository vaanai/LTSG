// Grok Bot's side door. Grok Bot is how the owner reaches the box from his
// phone, so every reply carries a short plain `text` it can read out as is:
// numbered choices and a desk link, nothing else.
import type { Hq } from '../engine/hq.ts';
import type { EngineApi, SinceView, ControlAction } from '../engine/contract.ts';
import type { Decision, Item } from '../types.ts';
import { Router, HttpError, asObject, str, optStr, optInt, oneOf } from './router.ts';
import { CONTROL_ACTIONS, optProject, sinceTs } from './routes.ts';
import { deskLink, oneLine, choicesLine } from './text.ts';

export function decisionText(hq: Hq, d: Decision): string {
  const lines = [`#${d.id} ${oneLine(d.question, 200)}`];
  if (d.facts) lines.push(oneLine(d.facts, 300));
  if (d.risk !== 'reversible') lines.push(`Careful: ${d.risk}.`);
  lines.push(choicesLine(d));
  lines.push(deskLink(hq, d.item_id));
  return lines.join('\n');
}

function itemLine(hq: Hq, item: Item, lead: string): string {
  return `${lead} #${item.id}: ${oneLine(item.title, 120)}\n${deskLink(hq, item.id)}`;
}

export function sinceText(view: SinceView): string {
  if (!view.lines.length) return `Nothing new since ${view.since}.`;
  return view.lines.join('\n');
}

export function botRouter(hq: Hq, engine: EngineApi): Router {
  const r = new Router();

  r.get('/api/bot/needs-me', () => {
    const decisions = engine.board().needs_you.filter(d => d.status === 'open');
    if (!decisions.length) return { text: 'Nothing needs you right now.', decisions };
    const head = decisions.length === 1 ? '1 thing needs you:' : `${decisions.length} things need you:`;
    const shown = decisions.slice(0, 5).map(d => decisionText(hq, d));
    const more = decisions.length > 5 ? [`…and ${decisions.length - 5} more on the desk: ${deskLink(hq)}`] : [];
    return { text: [head, ...shown, ...more].join('\n\n'), decisions };
  });

  r.post('/api/bot/answer', ctx => {
    const b = asObject(ctx.body);
    const id = optInt(b, 'decision_id', { min: 1 });
    if (id === undefined) throw new HttpError(400, 'decision_id is needed');
    const d = hq.store.getDecision(id);
    if (!d) throw new HttpError(404, `no card #${id}`);
    if (d.status !== 'open') return { decision: d, text: `#${id} is already ${d.status}${d.answer ? ` (${labelOf(d, d.answer)})` : ''}.` };
    let key: string;
    if (b.key !== undefined) {
      key = str(b, 'key', { max: 100 });
    } else {
      const n = optInt(b, 'choice', { min: 1, max: d.options.length });
      if (n === undefined) throw new HttpError(400, 'send key or choice (1-based)');
      key = d.options[n - 1].key;
    }
    if (!d.options.some(o => o.key === key)) throw new HttpError(400, `#${id} has no choice "${key}". Choices: ${choicesLine(d)}`);
    const note = optStr(b, 'note', { max: 5000 }) ?? null;
    const decision = engine.answer(id, key, note, 'grokbot');
    return { decision, text: `Done: #${id} → ${labelOf(d, key)}.` };
  });

  r.post('/api/bot/say', ctx => {
    const b = asObject(ctx.body);
    const text = str(b, 'text', { max: 20_000 });
    const project_id = optProject(hq, b.project_id);
    const item = engine.ask(text, { source: 'grokbot', actor: 'grokbot', project_id });
    return { item, text: itemLine(hq, item, 'Got it, filed as') };
  });

  r.post('/api/bot/control', ctx => {
    const action = oneOf(asObject(ctx.body), 'action', CONTROL_ACTIONS);
    const out = engine.control(action, 'grokbot');
    const words: Record<ControlAction, string> = {
      pause: 'Paused. Nothing new starts until you say resume.',
      resume: 'Resumed. The team is working again.',
      quiet: 'Quiet mode on. Only things that need you and alarms will come through.',
      normal: 'Quiet mode off.',
      restart: 'Restarting the box. Back in a few seconds.',
      backup: 'Backing up the box now. You will hear if it fails.',
      weekly_look: 'Looking at who does what now. A card comes if there is something to change.',
    };
    const text = words[action];
    return { ...out, text };
  });

  r.post('/api/bot/undo', ctx => {
    const b = asObject(ctx.body ?? {});
    let id = optInt(b, 'item_id', { min: 1 });
    if (id === undefined) {
      const last = lastMerged(hq);
      if (!last) return { item: null, text: 'There is no merge to undo.' };
      id = last.id;
    }
    if (!hq.store.getItem(id)) throw new HttpError(404, `no item #${id}`);
    const item = engine.itemAction(id, 'undo', 'undo asked through Grok Bot');
    return { item, text: itemLine(hq, item, 'Undoing') };
  });

  r.get('/api/bot/since', ctx => {
    const view = engine.since(sinceTs(hq, ctx.query.get('ts')));
    return { text: sinceText(view), ...view };
  });

  return r;
}

function labelOf(d: Decision, key: string): string {
  return d.options.find(o => o.key === key)?.label ?? key;
}

function lastMerged(hq: Hq): Item | null {
  const merged = hq.store.listItems({ states: ['done'], limit: 500 }).filter(i => i.merge_sha);
  merged.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return merged[0] ?? null;
}
