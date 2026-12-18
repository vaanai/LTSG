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
import { renameSync } from 'node:fs';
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
