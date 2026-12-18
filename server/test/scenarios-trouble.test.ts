// Scenarios where work runs into trouble, over HTTP:
//  - a teammate that goes quiet is stopped and retried warm, then fresh, then
//    left for the owner; his Retry gives it a fresh count
//  - the owner's Stop leaves the work where it is; Retry carries on in the
//    same session
//  - a project whose repo goes missing holds its code work and picks up when
//    the repo is back; a paused project holds only its own work
//  - unverified work (refused steps) never merges without its checks: Merge
//    runs them first, and when they fail, merging is his explicit choice
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startBox, makeRepo, guardPath, sh, waitFor, tempDir, cleanup } from './helpers/scenario.ts';
import type { Box } from './helpers/scenario.ts';

const FAST = '30';
process.env.HQ_MOCK_DELAY_MS = FAST;

let dir: string;
let box: Box;
let repo: string;
let other: string;
let strict: string;

before(async () => {
  dir = tempDir('hq-scn-trouble-');
  guardPath(dir);
  repo = makeRepo(dir, 'repo', { union: true }).repo;
  other = makeRepo(dir, 'other', { union: true }).repo;
  strict = makeRepo(dir, 'strict', { union: true }).repo;
  box = await startBox(dir, {
    projects: [
      { id: 'demo', name: 'Demo', repo_path: repo, checks: ['test -f MOCK_NOTES.md'] },
      { id: 'other', name: 'Other', repo_path: other, checks: ['test -f MOCK_NOTES.md'] },
      // Its checks fail until someone adds APPROVED.md.
      { id: 'strict', name: 'Strict', repo_path: strict, checks: ['test -f APPROVED.md'] },
    ],
    settings: {
      stall_minutes: 0.01, // 0.6 s of silence counts as gone quiet
      retry: { same_session_first: true, switch_vendor_after: 2, give_up_after: 4 },
    },
    grokbotHook: true,
  });
});

after(async () => {
  process.env.HQ_MOCK_DELAY_MS = FAST;
  await box?.stop();
  cleanup(dir);
});

const events = async (id: number): Promise<any[]> => (await box.client.ok('GET', `/api/events?item_id=${id}&limit=500`)).events;
const workRuns = async (id: number): Promise<any[]> =>
  ((await box.client.item(id)).runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry').sort((a, b) => a.id - b.id);

test('a teammate that goes quiet: retried warm, then fresh, then left for him; his Retry starts the count again', async () => {
  const c = box.client;
  process.env.HQ_MOCK_DELAY_MS = '20000'; // progress every 5 s: far quieter than 0.6 s
  let id = 0;
  try {
    id = await c.launch({ project_id: 'demo', title: 'Goes quiet', body: 'add a note' });
    await c.waitState(id, 'stuck', 15_000);
    await waitFor('three quiet runs and a stop', async () => (await events(id)).some(e => e.type === 'item.stuck' && /keeps going quiet/.test(e.summary)), 10_000);
  } finally {
    process.env.HQ_MOCK_DELAY_MS = FAST;
  }
  const runs = await workRuns(id);
  assert.equal(runs.length, 3, 'stopped three times');
  assert.ok(runs.every(r => r.status === 'cancelled' || r.status === 'failed'), runs.map(r => r.status).join(','));
  assert.equal(runs[1].resume_of, runs[0].id, 'the first retry continues the same session');
  assert.equal(runs[2].resume_of ?? null, null, 'the second retry starts fresh');
  const ev = await events(id);
  assert.equal(ev.filter(e => e.type === 'teammate.quiet' && e.importance === 'alarm').length, 3, 'an alarm each time');
  await waitFor('Grok Bot heard the alarm', () => box.posts.some(p => p.body?.event?.type === 'teammate.quiet' && p.body?.importance === 'alarm'));

  const retried = await c.ok('POST', `/api/items/${id}/action`, { action: 'retry', note: 'try again, it should be quick' });
  assert.equal(retried.item.failures, 0);
  const card = await c.waitCard(id, 'merge');
  await c.answer(card.id, 'merge');
  await c.waitState(id, 'done');
});

test('Stop leaves the work where it is; Retry carries on in the same session', async () => {
  const c = box.client;
  process.env.HQ_MOCK_DELAY_MS = '400'; // progress every 100 ms: busy, not quiet
  let id = 0;
  try {
    id = await c.launch({ project_id: 'demo', title: 'Stopped half-way', body: 'add a note' });
    await waitFor('the run under way', async () => (await workRuns(id)).some(r => r.status === 'running' && r.session_id));
    const stopped = await c.ok('POST', `/api/items/${id}/action`, { action: 'stop' });
    assert.equal(stopped.item.state, 'stuck');
    await waitFor('the run stopped', async () => (await workRuns(id)).every(r => r.status !== 'running'));
    await new Promise(r => setTimeout(r, 500));
    assert.equal(await c.stateOf(id), 'stuck', 'it waits for him; the heartbeat leaves a stop alone');
    const wt = (await c.item(id)).item.worktree;
    assert.ok(wt, 'the worktree is kept');
  } finally {
    process.env.HQ_MOCK_DELAY_MS = FAST;
  }
  await c.ok('POST', `/api/items/${id}/action`, { action: 'retry' });
  const card = await c.waitCard(id, 'merge');
  const runs = await workRuns(id);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].resume_of, runs[0].id, 'carried on in the same session');
  await c.answer(card.id, 'merge');
  await c.waitState(id, 'done');
});

test('a missing repo holds that project\'s code work and only that; it picks up when the repo is back', async () => {
  const c = box.client;
  const away = `${other}-moved`;
  renameSync(other, away);
  let held = 0;
  try {
    held = await c.launch({ project_id: 'other', title: 'Needs its repo', body: 'add a note' });
    await waitFor('the repo_missing event', async () =>
      (await c.ok('GET', '/api/events?limit=300')).events.some((e: any) => e.type === 'project.repo_missing' && e.project_id === 'other'));
    const d = await c.item(held);
    assert.equal(d.item.state, 'queued');
    assert.equal(d.runs.length, 0, 'code work never runs without its repo');
    assert.match(d.item.waiting_on, /repo/);
    // Another project's work carries on meanwhile.
    const fine = await c.launch({ project_id: 'demo', title: 'Unaffected', body: 'add a note' });
    await c.waitCard(fine, 'merge');
    await c.ok('POST', `/api/items/${fine}/action`, { action: 'cancel' });
  } finally {
    renameSync(away, other);
  }
  await waitFor('the repo_found event', async () =>
    (await c.ok('GET', '/api/events?limit=300')).events.some((e: any) => e.type === 'project.repo_found' && e.project_id === 'other'));
  const card = await c.waitCard(held, 'merge');
  await c.answer(card.id, 'merge');
  await c.waitState(held, 'done');
  assert.ok(sh(other, 'log', '--merges', '--format=%s').includes(`Merge #${held}:`));
});

test('a paused project holds its own work while the rest of the team keeps going', async () => {
  const c = box.client;
  const p = await c.call('PATCH', '/api/projects/other', { paused: 1 });
  assert.equal(p.status, 200, p.text);
  const waits = await c.launch({ project_id: 'other', title: 'Waits for its project', body: 'add a note' });
  const goes = await c.launch({ project_id: 'demo', title: 'Goes ahead', body: 'add a note' });
  await c.waitCard(goes, 'merge');
  const d = await c.item(waits);
  assert.equal(d.item.state, 'queued');
  assert.equal(d.runs.length, 0);
  assert.equal(d.item.waiting_on, 'the project (paused)');
  assert.equal((await c.call('PATCH', '/api/projects/other', { paused: 0 })).status, 200);
  await c.waitCard(waits, 'merge');
  for (const id of [waits, goes]) await c.ok('POST', `/api/items/${id}/action`, { action: 'cancel' });
});

test('unverified work: Merge runs the checks first; when they fail it stays put and merging anyway is his call', async () => {
  const c = box.client;
  // Checks pass: Merge on unverified work verifies, then merges.
  const ok = await c.launch({ project_id: 'demo', title: 'Refused a step', body: 'mock:deny add a note' });
  const unv = await c.waitCard(ok, 'unverified');
  assert.equal(unv.timeout_at, null);
  await c.ok('POST', `/api/items/${ok}/action`, { action: 'merge' });
  await c.waitState(ok, 'done');
  assert.ok((await c.item(ok)).notes.some((n: any) => n.kind === 'check' && /Before merging/.test(n.body) && /passed/.test(n.body)));

  // Checks fail: nothing merges until he says so.
  const bad = await c.launch({ project_id: 'strict', title: 'Refused and failing', body: 'mock:deny add a note' });
  await c.waitCard(bad, 'unverified');
  const head = sh(strict, 'rev-parse', 'main').trim();
  await c.ok('POST', `/api/items/${bad}/action`, { action: 'merge' });
  const card = await waitFor('the checks-failed card', async () => {
    const k = await c.openCard(bad, 'merge');
    return k && k.options.some((o: any) => o.key === 'merge_anyway') ? k : null;
  });
  assert.equal(card.default_key, null, 'no default: it never merges on its own');
  assert.match(card.facts, /test -f APPROVED\.md/);
  assert.equal(await c.stateOf(bad), 'unverified');
  assert.equal(sh(strict, 'rev-parse', 'main').trim(), head, 'nothing merged');
  assert.ok((await events(bad)).some(e => e.type === 'item.merge_checks_failed' && e.importance === 'notable'));
  await c.answer(card.id, 'merge_anyway');
  await c.waitState(bad, 'done');
  assert.ok(sh(strict, 'log', '--merges', '--format=%s').includes(`Merge #${bad}:`));
});

test('an undo that can\'t apply cleanly says so, leaves main clean, and can be tried again', async () => {
  const c = box.client;
  const clash = makeRepo(dir, 'undo-clash').repo; // no union: neighbouring lines in MOCK_NOTES.md clash on revert
  assert.equal((await c.ok('POST', '/api/projects', { id: 'undoclash', name: 'Undo clash', repo_path: clash, checks: ['test -f MOCK_NOTES.md'] })).project.id, 'undoclash');
  const a = await c.launch({ project_id: 'undoclash', title: 'Older change', body: 'add a note' });
  await c.answer((await c.waitCard(a, 'merge')).id, 'merge');
  await c.waitState(a, 'done');
  const b = await c.launch({ project_id: 'undoclash', title: 'Newer change on top', body: 'add a note' });
  await c.answer((await c.waitCard(b, 'merge')).id, 'merge');
  await c.waitState(b, 'done');
  const head = sh(clash, 'rev-parse', 'main').trim();

  // Undo the older one: its line now has a neighbour from the newer merge.
  await c.ok('POST', `/api/items/${a}/action`, { action: 'undo' });
  const problem = await waitFor('the box to say the undo failed', async () => (await events(a)).find(e => e.type === 'box.problem'));
  assert.equal(problem.importance, 'alarm');
  assert.match(problem.summary, /undoing the merge/);
  assert.equal(await c.stateOf(a), 'done', 'not marked undone when it wasn\'t');
  assert.equal(sh(clash, 'rev-parse', 'main').trim(), head, 'main untouched');
  assert.equal(sh(clash, 'status', '--porcelain').trim(), '', 'no half-done revert left behind');
  // Not wedged: he can undo the newer one, then the older one.
  await c.ok('POST', `/api/items/${b}/action`, { action: 'undo' });
  await c.waitState(b, 'undone');
  await c.ok('POST', `/api/items/${a}/action`, { action: 'undo' });
  await c.waitState(a, 'undone');
});

// After an undo, the item's branch is still "merged" as far as git is concerned
// (the revert doesn't change that), so carrying on warm on it would conflict with
// the revert or merge with the original change still reverted. Retry on an undone
// item starts fresh: a new branch from the current main with the change re-applied
// (the undo reverted), a cold run told it was merged and undone, then a merge card.
test('Retry after Undo brings the whole change back when it merges again', async () => {
  const c = box.client;
  // Its own repo without the union merge driver, with the notes file already on main.
  const redo = makeRepo(dir, 'redo').repo;
  writeFileSync(join(redo, 'MOCK_NOTES.md'), '# notes\n');
  sh(redo, 'add', 'MOCK_NOTES.md');
  sh(redo, 'commit', '-q', '-m', 'notes');
  await c.ok('POST', '/api/projects', { id: 'redo', name: 'Redo', repo_path: redo, checks: ['test -f MOCK_NOTES.md'] });
  const id = await c.launch({ project_id: 'redo', title: 'Undo then redo', body: 'add a note' });
  await c.answer((await c.waitCard(id, 'merge')).id, 'merge');
  await c.waitState(id, 'done');
  const notes = (): string => sh(redo, 'show', 'main:MOCK_NOTES.md');
  const original = notes().split('\n').find(l => l.startsWith(`- #${id} `))!;
  assert.ok(original);
  await c.ok('POST', `/api/items/${id}/action`, { action: 'undo' });
  await c.waitState(id, 'undone');
  assert.ok(!notes().includes(original));

  await c.ok('POST', `/api/items/${id}/action`, { action: 'retry', note: 'bring it back' });
  // He merges whatever comes back, as many times as it asks.
  await waitFor(`#${id} to land or give up`, async () => {
    const d = await c.item(id);
    if (['done', 'failed'].includes(d.item.state)) return true;
    const card = (d.decisions ?? []).find((x: any) => x.kind === 'merge' && x.status === 'open');
    if (card) await c.answer(card.id, 'merge');
    return false;
  }, 15_000, 50);
  const ev = (await events(id)).filter(e => e.type === 'item.merge_conflict').map(e => e.summary);
  assert.equal(await c.stateOf(id), 'done', `merged again (instead: ${ev[0] ?? 'no conflict'})`);
  assert.ok(notes().includes(original), 'the original change is back on main');
  const d = await c.item(id);
  assert.notEqual(d.item.branch, null);
  const builds = (d.runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry');
  assert.equal(builds[0].resume_of, null, 'the redo starts a fresh session, not the merged branch\'s');
  assert.ok((d.notes as any[]).some(n => n.kind === 'context' && /Brought the undone change back/.test(n.body)));
});

// The box stops after making the redo's fresh worktree but before re-applying the
// undone change. When it starts again the change still comes back.
test('Retry after Undo still re-applies the change when the box stopped after making its worktree', async () => {
  const c = box.client;
  const redo = makeRepo(dir, 'redo-stop').repo;
  writeFileSync(join(redo, 'MOCK_NOTES.md'), '# notes\n');
  sh(redo, 'add', 'MOCK_NOTES.md');
  sh(redo, 'commit', '-q', '-m', 'notes');
  await c.ok('POST', '/api/projects', { id: 'redostop', name: 'Redo stop', repo_path: redo, checks: ['test -f MOCK_NOTES.md'] });
  const id = await c.launch({ project_id: 'redostop', title: 'Undo then redo after a stop', body: 'add a note' });
  await c.answer((await c.waitCard(id, 'merge')).id, 'merge');
  await c.waitState(id, 'done');
  const notes = (): string => sh(redo, 'show', 'main:MOCK_NOTES.md');
  const original = notes().split('\n').find(l => l.startsWith(`- #${id} `))!;
  await c.ok('POST', `/api/items/${id}/action`, { action: 'undo' });
  await c.waitState(id, 'undone');

  box.engine.stop();
  try {
    box.engine.itemAction(id, 'retry', null);
    // What the box had done when it stopped: a fresh branch and worktree from main, nothing on it.
    const wt = join(dir, `redo-stop-wt-${id}`);
    const branch = `hq/${id}-redo-after-stop`;
    sh(redo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
    box.hq.store.updateItem(id, { branch, worktree: wt });
  } finally {
    box.engine.start();
  }
  await waitFor(`#${id} to land or give up`, async () => {
    const d = await c.item(id);
    if (['done', 'failed'].includes(d.item.state)) return true;
    const card = (d.decisions ?? []).find((x: any) => x.kind === 'merge' && x.status === 'open');
    if (card) await c.answer(card.id, 'merge');
    return false;
  }, 15_000, 50);
  assert.equal(await c.stateOf(id), 'done');
  assert.ok(notes().includes(original), 'the original change is back on main');
});
