// Scenarios about how teammates' work hangs together, over HTTP and the team tools:
//  - a teammate's follow-up becomes its own item, planned and worked like any ask
//  - a plan with several pieces becomes child items that run side by side; the
//    parent finishes only when every piece has
//  - two Duet sessions race to claim one item: exactly one gets it, the other is
//    told plainly; Duet's question to the owner comes back on the item
//
// The planner here is a fake Grok cloud agent: the box's real planning path
// (planner run → plan block → plan card → split) with the agent API answered in
// this process by an injected fetch, so nothing leaves the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBox, makeRepo, guardPath, sh, waitFor, tempDir, cleanup, mock, duet, DUET } from './helpers/scenario.ts';
import type { Box } from './helpers/scenario.ts';
import type { TeammateConfig } from '../src/config.ts';

process.env.HQ_MOCK_DELAY_MS = '30';
process.env.HQ_MOCK_LIMIT_RESET_MS = '1500'; // a practice usage limit resets after 1.5 s

let dir: string;
let box: Box;
let repo: string;

const planner: TeammateConfig = {
  id: 'planner', name: 'Fake planner', adapter: 'grok-cloud', enabled: true, vendor: 'xai', good_at: 'planning only',
  models: ['grok-plan'], default_model: 'grok-plan', default_effort: 'high', max_parallel: 4,
};

// The plan the fake planner writes for a prompt: two pieces when the ask says SPLIT-IN-TWO.
function planFor(prompt: string): unknown {
  const title = /# Something to plan \(item #\d+[^)]*\)\n\n([^\n]+)/.exec(prompt)?.[1]?.slice(0, 80) ?? 'Do it';
  const piece = (t: string, brief: string): unknown => ({ title: t, teammate: 'mock', model: 'mock', effort: 'high', brief, done_when: 'the checks pass', risks: [] });
  if (prompt.includes('SPLIT-IN-TWO')) {
    return { kind: 'change', summary: 'Two independent pieces.', pieces: [piece('First piece', 'Write the first half.'), piece('Second piece', 'Write the second half.')] };
  }
  return { kind: 'change', summary: 'One piece.', pieces: [piece(title, prompt.slice(0, 200))] };
}

const agents = new Map<string, string>();
let agentSeq = 0;
const fakeGrok: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  assert.equal(url.host, 'grok.invalid', 'the fake planner never reaches a real host');
  if (init?.method === 'POST' && url.pathname === '/v1/agents') {
    const body = JSON.parse(String(init.body));
    const id = `plan-${++agentSeq}`;
    agents.set(id, `Here's the plan.\n\n\`\`\`plan\n${JSON.stringify(planFor(body.prompt.text))}\n\`\`\`\n`);
    return json({ id, status: 'RUNNING', model: { id: body.model.id } });
  }
  const m = /^\/v1\/agents\/([^/]+)(\/stop)?$/.exec(url.pathname);
  if (m && m[2]) return json({ id: m[1], status: 'STOPPED' });
  if (m) return json({ id: m[1], status: 'FINISHED', model: { id: 'grok-plan' }, result: agents.get(m[1]) ?? '' });
  return new Response('not found', { status: 404 });
};

before(async () => {
  dir = tempDir('hq-scn-team-');
  guardPath(dir);
  repo = makeRepo(dir, 'repo', { union: true }).repo;
  box = await startBox(dir, {
    projects: [{ id: 'demo', name: 'Demo', repo_path: repo, checks: ['test -f MOCK_NOTES.md'] }],
    settings: {
      teammates: [mock, duet, planner],
      planner: { teammate: 'planner', model: 'grok-plan', effort: 'high' },
      plan_autostart_seconds: 3600, // plan cards wait for an answer
    },
    secrets: { grokApiKey: 'fake-key', grokApiBase: 'http://grok.invalid' },
    engine: { adapters: { fetch: fakeGrok, grokPollMs: 10 } },
  });
});

after(async () => {
  await box?.stop();
  cleanup(dir);
});

const workRuns = async (id: number): Promise<any[]> =>
  ((await box.client.item(id)).runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry');

test('a teammate\'s follow-up becomes its own item, is planned and is worked like any ask', async () => {
  const c = box.client;
  const parent = await c.launch({ project_id: 'demo', title: 'Change with a follow-up', body: 'mock:followup add a note' });
  const card = await c.waitCard(parent, 'merge');
  const follow = await waitFor('the follow-up item', async () =>
    (await c.ok('GET', '/api/items?project_id=demo&limit=200')).items.find((i: any) => i.title === `Follow-up from #${parent}`));
  const fd = await c.item(follow.id);
  assert.equal(fd.item.source, 'teammate');
  assert.match(fd.item.body, new RegExp(`\\(Follow-up from #${parent}: Change with a follow-up\\)`), 'the follow-up names where it came from');
  assert.equal(fd.item.outside_text, 0);
  const created = (await c.ok('GET', `/api/events?item_id=${follow.id}`)).events.find((e: any) => e.type === 'item.created');
  assert.equal(created.importance, 'notable', 'the owner hears about work the team filed');
  assert.equal(created.actor, 'mock');
  // The lesson from the same handoff is kept on the project.
  assert.ok((await c.item(parent)).notes.some((n: any) => n.kind === 'lesson'));

  // The follow-up goes through the planner and waits on its plan card like an ask.
  const plan = await c.waitCard(follow.id, 'plan');
  assert.match(plan.facts, /Practice teammate \(mock, high\)/);
  await c.answer(plan.id, 'go');
  const fcard = await c.waitCard(follow.id, 'merge');
  for (const d of [card, fcard]) await c.answer(d.id, 'merge');
  await c.waitState(parent, 'done');
  await c.waitState(follow.id, 'done');
  assert.ok(sh(repo, 'log', '--merges', '--format=%s', 'main').includes(`Merge #${follow.id}: Follow-up from #${parent}`));
});

test('a follow-up is linked to the item it came from, and outlives it', async () => {
  const c = box.client;
  const parent = await c.launch({ project_id: 'demo', title: 'Another follow-up', body: 'mock:followup mock:question', kind: 'research' });
  const follow = await waitFor('the follow-up item', async () =>
    (await c.ok('GET', '/api/items?project_id=demo&limit=200')).items.find((i: any) => i.title === `Follow-up from #${parent}`));
  try {
    const fd = await c.item(follow.id);
    assert.equal(fd.item.origin_id, parent, 'the follow-up names where it came from');
    assert.equal(fd.item.parent_id, null, 'a follow-up is its own work, not a piece of the item');
    const pd = await c.item(parent);
    assert.deepEqual((pd.follow_ups as any[]).map(f => f.id), [follow.id], 'the origin lists what grew out of it');
    assert.deepEqual(pd.children, [], 'and doesn\'t count it as one of its pieces');
    // Cancelling where it came from leaves the follow-up alone.
    await c.ok('POST', `/api/items/${parent}/action`, { action: 'cancel' });
    await c.waitState(parent, 'cancelled');
    await new Promise(r => setTimeout(r, 200));
    assert.notEqual(await c.stateOf(follow.id), 'cancelled');
  } finally {
    await c.ok('POST', `/api/items/${follow.id}/action`, { action: 'cancel' });
  }
});

test('a plan in two pieces runs both side by side; the parent finishes only when both have', async () => {
  const c = box.client;
  const id = (await c.ok('POST', '/api/ask', { text: 'Build the two-part welcome SPLIT-IN-TWO', project_id: 'demo' })).item.id as number;
  const plan = await c.waitCard(id, 'plan');
  assert.match(plan.facts, /1\. Practice teammate \(mock, high\): First piece/);
  assert.match(plan.facts, /2\. Practice teammate \(mock, high\): Second piece/);
  const plannerRun = (await c.item(id)).runs.find((r: any) => r.role === 'planner');
  assert.equal(plannerRun?.teammate, 'planner', 'the planner run planned it');
  await c.answer(plan.id, 'go');

  const kids = await waitFor('two pieces', async () => {
    const all = (await c.ok('GET', '/api/items?project_id=demo&limit=200')).items as any[];
    const k = all.filter(i => i.parent_id === id);
    return k.length === 2 ? k.sort((a, b) => a.id - b.id) : null;
  });
  assert.deepEqual(kids.map(k => k.title), ['First piece', 'Second piece']);
  assert.equal(await c.stateOf(id), 'running', 'the parent runs while its pieces do');
  assert.ok((await c.ok('GET', `/api/events?item_id=${id}`)).events.some((e: any) => e.type === 'item.split'));

  const [one, two] = await Promise.all(kids.map(k => c.waitCard(k.id, 'merge')));
  const b1 = (await c.item(kids[0].id)).item.branch;
  const b2 = (await c.item(kids[1].id)).item.branch;
  assert.notEqual(b1, b2, 'each piece on its own branch');
  // Both pieces were worked at the same time (their runs overlap).
  const runOf = async (k: any): Promise<any> => (await c.item(k.id)).runs.find((r: any) => r.role === 'builder');
  const [r1, r2] = await Promise.all(kids.map(runOf));
  assert.ok(r1.started_at < r2.ended_at && r2.started_at < r1.ended_at, 'the two pieces ran side by side');

  // One piece merged: the parent is still running.
  await c.answer(one.id, 'merge');
  await c.waitState(kids[0].id, 'done');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(await c.stateOf(id), 'running', 'not done while a piece waits');
  await c.answer(two.id, 'merge');
  await c.waitState(kids[1].id, 'done');
  await c.waitState(id, 'done');
  const p = (await c.item(id)).item;
  assert.match(p.result, new RegExp(`#${kids[0].id} First piece: done`));
  assert.match(p.result, new RegExp(`#${kids[1].id} Second piece: done`));
  assert.ok((await c.ok('GET', `/api/events?item_id=${id}`)).events.some((e: any) => e.type === 'item.done' && /All pieces/.test(e.summary)));
  const merges = sh(repo, 'log', '--merges', '--format=%s', 'main');
  for (const k of kids) assert.ok(merges.includes(`Merge #${k.id}:`));
});

test('two Duet sessions race for one item: one claims it, the other is told plainly; Duet\'s question comes back on the item', async () => {
  const c = box.client;
  const id = await c.launch({ project_id: 'demo', teammate: 'duet', model: 'opus', effort: 'high', title: 'Ask the testers', body: 'Find out how onboarding feels', kind: 'research' });
  assert.deepEqual((await c.tool(DUET, 'next_work', {})).map((i: any) => i.id), [id]);

  // Two sessions on the same Duet token claim at the same moment.
  const [x, y] = await Promise.all([c.toolRaw(DUET, 'claim', { item_id: id }), c.toolRaw(DUET, 'claim', { item_id: id })]);
  const wins = [x, y].filter(r => !r.isError);
  const losses = [x, y].filter(r => r.isError);
  assert.equal(wins.length, 1, 'exactly one claim wins');
  assert.equal(losses.length, 1);
  assert.equal(wins[0].json.state, 'running');
  assert.match(losses[0].text, new RegExp(`#${id} isn't waiting for duet \\(it's running, for duet\\)`), 'the loser hears why');
  const pullRuns = (await c.item(id)).runs.filter((r: any) => r.adapter === 'pull');
  assert.equal(pullRuns.length, 1, 'one claim, one run');
  assert.deepEqual(await c.tool(DUET, 'next_work', {}), [], 'nothing left for the other session to take');

  // Duet asks the owner something mid-work.
  const q = await c.tool(DUET, 'ask_owner', { item_id: id, question: 'Email all 12 testers or only the active ones?', options: [{ key: 'all', label: 'All 12' }, { key: 'active', label: 'Only active' }] });
  assert.equal(q.kind, 'question');
  assert.equal(q.asked_by, 'duet');
  const needs = await c.ok('GET', '/api/bot/needs-me', undefined, 'scn-grokbot-token');
  assert.match(needs.text, /Email all 12 testers/);
  await c.answer(q.id, 'active', 'Skip the two who left.');

  // The answer is on the item for Duet to read.
  const ctx = await c.tool(DUET, 'item_context', { item_id: id });
  const answer = ctx.notes.find((n: any) => n.kind === 'owner' && /Email all 12 testers/.test(n.body));
  assert.ok(answer, 'the answer is a note on the item');
  assert.match(answer.body, /A: Only active/);
  assert.match(answer.body, /Skip the two who left/);
  assert.equal((await c.item(id)).item.state, 'running', 'Duet keeps the item while it reads the answer');

  // A question asked before claiming: the item stays queued for Duet, the answer waits on it.
  const later = await c.launch({ project_id: 'demo', teammate: 'duet', model: 'opus', effort: 'high', title: 'Plan the survey', body: 'Draft questions', kind: 'research' });
  const q2 = await c.tool(DUET, 'ask_owner', { item_id: later, question: 'Five questions or ten?', options: [{ key: '5', label: 'Five' }, { key: '10', label: 'Ten' }] });
  await c.answer(q2.id, '5');
  assert.deepEqual((await c.tool(DUET, 'next_work', {})).map((i: any) => i.id), [later], 'still waiting for Duet to pick it up');
  assert.ok((await c.tool(DUET, 'item_context', { item_id: later })).notes.some((n: any) => /Five questions or ten\?\nA: Five/.test(n.body)));

  // The winner hands off; a late handoff from the other session is refused.
  await c.tool(DUET, 'handoff', { item_id: id, did: 'Asked the 10 active testers.', evidence: '10 emails', not_done: 'nothing', unsure: 'nothing', next: 'read replies', review_wanted: false });
  await c.waitState(id, 'done');
  const late = await c.toolRaw(DUET, 'handoff', { item_id: id, did: 'Me too.', evidence: '-', not_done: '-', unsure: '-', next: '-', review_wanted: false });
  assert.equal(late.isError, true);
  assert.match(late.text, new RegExp(`#${id} isn't claimed by duet`));
  assert.match((await c.item(id)).item.result, /10 active testers/, 'the first handoff stands');
  await c.ok('POST', `/api/items/${later}/action`, { action: 'cancel' });
});

test('"ask for changes" goes back to the same session with his note, and a fresh merge card follows', async () => {
  const c = box.client;
  const id = await c.launch({ project_id: 'demo', title: 'Wording change', body: 'add a note' });
  const first = await c.waitCard(id, 'merge');
  await c.answer(first.id, 'changes', 'Make the note shorter.');
  const second = await waitFor('a fresh merge card', async () => { const card = await c.openCard(id, 'merge'); return card && card.id !== first.id ? card : null; });
  const d = await c.item(id);
  const work = (d.runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry').sort((x, y) => x.id - y.id);
  assert.equal(work.length, 2);
  assert.equal(work[1].resume_of, work[0].id, 'the same session carries on');
  assert.ok(d.notes.some((n: any) => n.kind === 'owner' && n.body === 'Make the note shorter.'), 'his note is on the item');
  assert.equal(d.item.failures, 0, 'asking for changes is not a failure');
  const firstCard = (await c.ok('GET', `/api/decisions?item_id=${id}`)).decisions.find((x: any) => x.id === first.id);
  assert.equal(firstCard.answer, 'changes');
  await c.answer(second.id, 'merge');
  await c.waitState(id, 'done');
});

test('a usage limit holds the teammate\'s work, says so once, and both items continue warm after the reset', async () => {
  const c = box.client;
  const since = (await c.ok('GET', '/api/events?limit=1')).events[0]?.id ?? 0;
  // Paused while both are filed, so they start together and both meet the limit.
  await c.ok('POST', '/api/control', { action: 'pause' });
  const ids = [
    await c.launch({ project_id: 'demo', title: 'Limited one', body: 'mock:limit add a note' }),
    await c.launch({ project_id: 'demo', title: 'Limited two', body: 'mock:limit add a note' }),
  ];
  await c.ok('POST', '/api/control', { action: 'resume' });
  await waitFor('both waiting for the limit', async () => {
    for (const id of ids) {
      const d = await c.item(id);
      if (d.item.state !== 'queued' || !/limit/i.test(d.item.waiting_on ?? '')) return false;
    }
    return true;
  });
  const cards = await Promise.all(ids.map(id => c.waitCard(id, 'merge', 15_000)));
  const events = (await c.ok('GET', `/api/events?after_id=${since}&limit=500`)).events as any[];
  assert.equal(events.filter(e => e.type === 'limit.reached').length, 1, 'one line per limit window, not one per item');
  assert.ok(events.some(e => e.type === 'limit.reset'));
  for (const id of ids) {
    const d = await c.item(id);
    assert.equal(d.item.failures, 0, 'a limit is not the teammate\'s failure');
    const work = (d.runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry').sort((x, y) => x.id - y.id);
    assert.equal(work.length, 2);
    assert.match(work[0].error ?? '', /limit/i);
    assert.equal(work[1].resume_of, work[0].id, 'continued warm on the same teammate');
    assert.equal(work[1].model_requested, work[0].model_requested, 'never a weaker stand-in');
  }
  for (const card of cards) await c.answer(card.id, 'merge');
  await Promise.all(ids.map(id => c.waitState(id, 'done')));
});

test('cancelling a split item cancels its pieces and clears their worktrees', async () => {
  const c = box.client;
  const id = (await c.ok('POST', '/api/ask', { text: 'Another two-part change SPLIT-IN-TWO', project_id: 'demo' })).item.id as number;
  await c.answer((await c.waitCard(id, 'plan')).id, 'go');
  const kids = await waitFor('two pieces', async () => {
    const k = ((await c.ok('GET', '/api/items?project_id=demo&limit=300')).items as any[]).filter(i => i.parent_id === id);
    return k.length === 2 ? k : null;
  });
  await Promise.all(kids.map(k => c.waitCard(k.id, 'merge')));
  await c.ok('POST', `/api/items/${id}/action`, { action: 'cancel' });
  for (const k of kids) {
    await c.waitState(k.id, 'cancelled');
    assert.equal(await c.openCard(k.id, 'merge'), undefined, 'its merge card is gone');
    await waitFor(`#${k.id}'s worktree cleared`, async () => !(await c.item(k.id)).item.worktree);
  }
  assert.equal(await c.stateOf(id), 'cancelled');
  const wts = sh(repo, 'worktree', 'list', '--porcelain');
  for (const k of kids) assert.doesNotMatch(wts, new RegExp(`/worktrees/demo/${k.id}\\b`));
});

test('the team tools keep work moving: file a linked piece, wake a failed item for a fresh try, keep the notes current', async () => {
  const c = box.client;
  // A failed item: tries ran out.
  const stuck = await c.launch({ project_id: 'demo', title: 'Keeps failing', body: 'mock:fail add a note' });
  await c.waitState(stuck, 'failed');
  const before = (await workRuns(stuck)).length;
  assert.equal(before, 4, 'four tries, then it gave up');

  // Duet wakes it with a reason: a fresh count, and it runs again.
  const woken = await c.tool(DUET, 'wake', { item_id: stuck, reason: 'the flaky dependency is fixed now' });
  assert.equal(woken.failures, 0);
  assert.ok(['queued', 'running'].includes(woken.state), woken.state);
  await waitFor('it ran again', async () => (await workRuns(stuck)).length > before);
  await c.waitState(stuck, 'failed'); // the practice failure is permanent
  const ev = (await c.ok('GET', `/api/events?item_id=${stuck}&limit=300`)).events as any[];
  assert.ok(ev.some(e => e.type === 'item.woken' && e.actor === 'duet' && /flaky dependency/.test(e.summary)));
  assert.equal((await workRuns(stuck)).length, before + 4, 'a full fresh count of tries');

  // Duet files a piece of work under it, linked.
  const piece = await c.tool(DUET, 'file_item', { project_id: 'demo', title: 'Pin the flaky dependency', body: 'Pin it to 1.2.3.', parent_id: stuck });
  assert.equal(piece.origin_id, stuck);
  assert.equal(piece.parent_id, null, 'filed work is never one of the stuck item\'s split pieces');
  assert.equal(piece.source, 'duet', 'filed as Duet\'s');
  assert.equal(piece.outside_text, 0, 'Duet\'s own words are not outside text');
  await c.waitCard(piece.id, 'plan');
  await c.ok('POST', `/api/items/${piece.id}/action`, { action: 'cancel' });

  // Duet keeps the project notes current; the owner sees who, why and what changed.
  const updated = await c.tool(DUET, 'update_project_notes', { project_id: 'demo', notes: 'Checks: test -f MOCK_NOTES.md\nFlaky: the dependency, pinned soon.', why: 'record the flaky dependency' });
  assert.match(updated.notes, /Flaky/);
  const notesEv = (await c.ok('GET', '/api/events?limit=300')).events.find((e: any) => e.type === 'project.notes_updated' && e.project_id === 'demo');
  assert.equal(notesEv.actor, 'duet');
  assert.match(notesEv.summary, /record the flaky dependency/);
  assert.deepEqual(notesEv.data.added, ['Checks: test -f MOCK_NOTES.md', 'Flaky: the dependency, pinned soon.']);
  const tooLong = await c.toolRaw(DUET, 'update_project_notes', { project_id: 'demo', notes: 'x'.repeat(5000), why: 'too much' });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /too long|under 4000/);
  assert.equal((await c.ok('GET', '/api/projects')).projects.find((p: any) => p.id === 'demo').notes, updated.notes, 'the long version was refused, the notes stand');
  await c.ok('POST', `/api/items/${stuck}/action`, { action: 'cancel' });
});
