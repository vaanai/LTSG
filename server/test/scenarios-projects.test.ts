// Scenarios across projects and at volume, driven over HTTP and the team tools:
//  - two projects stay apart: asks are routed by project, and one project's
//    items, notes, cards and events never show up in the other's views; merges
//    land only in their own repo
//  - eight asks at once on one repo all reach review, merge one after another
//    through the queue, and two can be undone newest first
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startBox, makeRepo, guardPath, sh, waitFor, tempDir, cleanup, DUET } from './helpers/scenario.ts';
import type { Box } from './helpers/scenario.ts';

process.env.HQ_MOCK_DELAY_MS = '30';

let dir: string;
let box: Box;
let repoA: string;
let repoB: string;
let repoMany: string;
let repoClash: string;

before(async () => {
  dir = tempDir('hq-scn-projects-');
  guardPath(dir);
  repoA = makeRepo(dir, 'alpha').repo;
  repoB = makeRepo(dir, 'beta').repo;
  repoMany = makeRepo(dir, 'many', { union: true }).repo;
  repoClash = makeRepo(dir, 'clash').repo; // no union: two practice changes to MOCK_NOTES.md conflict
  box = await startBox(dir, {
    projects: [
      { id: 'alpha', name: 'Alpha', repo_path: repoA, checks: ['test -f MOCK_NOTES.md'] },
      { id: 'beta', name: 'Beta', repo_path: repoB, checks: ['test -f MOCK_NOTES.md'] },
      { id: 'many', name: 'Crowd', repo_path: repoMany, checks: ['test -f MOCK_NOTES.md'] },
      { id: 'clash', name: 'Clash', repo_path: repoClash, checks: ['test -f MOCK_NOTES.md'] },
    ],
    settings: { max_concurrent_runs: 3, retry: { same_session_first: true, switch_vendor_after: 2, give_up_after: 3 } },
  });
});

after(async () => {
  await box?.stop();
  cleanup(dir);
});

const mergeLines = (repo: string): string[] => sh(repo, 'log', '--merges', '--format=%s', 'main').split('\n').filter(Boolean);

test('two projects stay separate: routing, views, notes, cards, events and merges', async () => {
  const c = box.client;
  const a = (await c.ok('POST', '/api/ask', { text: 'Add the alpha welcome note mock:followup', project_id: 'alpha' })).item.id as number;
  const b = (await c.ok('POST', '/api/ask', { text: 'Add the beta welcome note', project_id: 'beta' })).item.id as number;
  // No project given: the project named in the text wins.
  const routed = (await c.ok('POST', '/api/ask', { text: 'Tidy the Beta readme' })).item;
  assert.equal(routed.project_id, 'beta', 'routed by the name in the ask');

  const cardA = await c.waitCard(a, 'merge');
  const cardB = await c.waitCard(b, 'merge');
  await c.waitCard(routed.id, 'merge');
  // The follow-up from alpha's teammate is filed in alpha.
  const follow = await waitFor('the alpha follow-up', async () => (await c.ok('GET', '/api/items?project_id=alpha&limit=100')).items.find((i: any) => i.title.startsWith(`Follow-up from #${a}`)));
  assert.equal(follow.project_id, 'alpha');

  // Team tools: a note and a question on beta, a lesson on alpha.
  await c.tool(DUET, 'add_note', { project_id: 'beta', item_id: b, body: 'Beta-only context: the readme is generated.', kind: 'context' });
  await c.tool(DUET, 'add_note', { project_id: 'alpha', body: 'Alpha-only lesson: keep notes short.', kind: 'lesson' });
  const q = await c.tool(DUET, 'ask_owner', { project_id: 'beta', question: 'Beta: which welcome wording?', options: [{ key: 'a', label: 'Short' }, { key: 'b', label: 'Long' }] });
  assert.equal(q.project_id, 'beta');
  // A note on alpha's item filed under beta's name still belongs to alpha, and so does its event.
  const crossed = await c.tool(DUET, 'add_note', { project_id: 'beta', item_id: a, body: 'crossed wires' });
  assert.equal(crossed.project_id, 'alpha', 'a note on an item belongs to that item\'s project');

  // Desk views by project.
  const itemsA = (await c.ok('GET', '/api/items?project_id=alpha&limit=100')).items as any[];
  const itemsB = (await c.ok('GET', '/api/items?project_id=beta&limit=100')).items as any[];
  assert.ok(itemsA.length >= 2 && itemsA.every(i => i.project_id === 'alpha'));
  assert.ok(itemsB.length >= 2 && itemsB.every(i => i.project_id === 'beta'));
  assert.ok(!itemsA.some(i => itemsB.some(j => j.id === i.id)));
  assert.deepEqual((await c.ok('GET', '/api/items?project_id=many')).items, [], 'an idle project shows nothing of the others');

  // The team's board, scoped to one project.
  const boardA = await c.tool(DUET, 'board', { project_id: 'alpha' });
  assert.ok(boardA.items.length >= 1);
  assert.ok(boardA.items.every((i: any) => i.project_id === 'alpha'), 'board(project_id) shows only that project');
  assert.ok(!boardA.items.some((i: any) => i.id === b));

  // One item's detail carries only its own project's notes, cards and events.
  for (const [id, pid] of [[a, 'alpha'], [b, 'beta']] as const) {
    const d = await c.item(id);
    assert.equal(d.item.project_id, pid);
    for (const n of d.notes) assert.equal(n.project_id, pid, `note ${n.id} on #${id}`);
    for (const x of d.decisions ?? []) assert.equal(x.project_id, pid, `card ${x.id} on #${id}`);
    const events = (await c.ok('GET', `/api/events?item_id=${id}&limit=500`)).events as any[];
    assert.ok(events.length > 0);
    for (const e of events) assert.equal(e.project_id, pid, `event ${e.type} on #${id}`);
  }
  assert.ok((await c.item(b)).notes.some((n: any) => /Beta-only/.test(n.body)));
  assert.ok(!(await c.item(a)).notes.some((n: any) => /Beta-only/.test(n.body)));
  // Lessons are per project: what alpha learned isn't fed to beta's teammates.
  assert.deepEqual(box.hq.store.listNotes({ project_id: 'beta', kind: 'lesson' }).map(n => n.body), []);
  assert.ok(box.hq.store.listNotes({ project_id: 'alpha', kind: 'lesson' }).some(n => /Alpha-only lesson/.test(n.body)));
  // Each project's cards carry their project.
  const open = (await c.ok('GET', '/api/decisions?status=open&limit=500')).decisions as any[];
  assert.equal(open.find(d => d.id === q.id)?.project_id, 'beta');
  assert.equal(open.find(d => d.id === cardA.id)?.project_id, 'alpha');

  // Worktrees live under their own project.
  const wtA = (await c.item(a)).item.worktree as string;
  const wtB = (await c.item(b)).item.worktree as string;
  assert.match(wtA, /worktrees\/alpha\//);
  assert.match(wtB, /worktrees\/beta\//);
  assert.ok(sh(repoA, 'worktree', 'list').includes(wtA));
  assert.ok(!sh(repoA, 'worktree', 'list').includes(wtB), 'beta\'s worktree isn\'t in alpha\'s repo');

  // Merges land only in their own repo.
  await c.answer(cardA.id, 'merge');
  await c.answer(cardB.id, 'merge');
  await c.waitState(a, 'done');
  await c.waitState(b, 'done');
  assert.ok(mergeLines(repoA).some(s => s.startsWith(`Merge #${a}:`)));
  assert.ok(!mergeLines(repoA).some(s => s.startsWith(`Merge #${b}:`)));
  assert.ok(mergeLines(repoB).some(s => s.startsWith(`Merge #${b}:`)));
  assert.ok(!mergeLines(repoB).some(s => s.startsWith(`Merge #${a}:`)));
  assert.match(readFileSync(join(repoA, 'MOCK_NOTES.md'), 'utf8'), new RegExp(`#${a} `));
  assert.doesNotMatch(readFileSync(join(repoA, 'MOCK_NOTES.md'), 'utf8'), new RegExp(`#${b} `));
  assert.doesNotMatch(readFileSync(join(repoB, 'MOCK_NOTES.md'), 'utf8'), new RegExp(`#${a} `));
  assert.equal(sh(repoB, 'branch', '--list', `hq/${a}-*`).trim(), '', 'no alpha branch in beta\'s repo');
  // Undo on alpha leaves beta alone.
  const headB = sh(repoB, 'rev-parse', 'main').trim();
  await c.ok('POST', `/api/items/${a}/action`, { action: 'undo' });
  await c.waitState(a, 'undone');
  assert.equal(sh(repoB, 'rev-parse', 'main').trim(), headB);

  for (const id of [follow.id, routed.id]) await c.ok('POST', `/api/items/${id}/action`, { action: 'cancel' });
  await c.answer(q.id, 'a');
});

test('eight asks at once: all reach review, merge through the queue one after another, undo two newest first', async () => {
  const c = box.client;
  const N = 8;
  const ids = (await Promise.all(Array.from({ length: N }, (_, k) =>
    c.ok('POST', '/api/ask', { text: `Add crowd note ${k + 1}`, project_id: 'many' })))).map(r => r.item.id as number);
  assert.equal(new Set(ids).size, N);

  const cards = await Promise.all(ids.map(id => c.waitCard(id, 'merge', 30_000)));
  // Never more than max_concurrent_runs (3) at once; the rest waited their turn.
  const runs = (await Promise.all(ids.map(async id => (await c.item(id)).runs as any[]))).flat().filter(r => r.role === 'builder');
  assert.equal(runs.length, N);
  const edges = runs.flatMap(r => [[Date.parse(r.started_at), 1], [Date.parse(r.ended_at), -1]] as [number, number][]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let live = 0;
  let peak = 0;
  for (const [, d] of edges) { live += d; peak = Math.max(peak, live); }
  assert.ok(peak <= 3, `at most 3 runs at once (saw ${peak})`);
  assert.ok(peak >= 2, 'they did run side by side');
  for (const id of ids) assert.equal(await c.stateOf(id), 'review');
  const branches = await Promise.all(ids.map(async id => (await c.item(id)).item.branch as string));
  assert.equal(new Set(branches).size, N, 'each item has its own branch');
  const tips = branches.map(b => sh(repoMany, 'rev-parse', b).trim());

  // He taps Merge on each card, quickly, without waiting for the one before.
  for (const card of cards) await c.answer(card.id, 'merge');
  await Promise.all(ids.map(id => c.waitState(id, 'done', 30_000)));

  const merges = mergeLines(repoMany).filter(s => /^Merge #\d+:/.test(s));
  assert.equal(merges.length, N, 'eight merge commits');
  for (const id of ids) assert.equal(merges.filter(s => s.startsWith(`Merge #${id}:`)).length, 1, `#${id} merged once`);
  for (const tip of tips) assert.doesNotThrow(() => sh(repoMany, 'merge-base', '--is-ancestor', tip, 'main'), 'no commit was lost');
  const notes = readFileSync(join(repoMany, 'MOCK_NOTES.md'), 'utf8');
  for (const id of ids) assert.match(notes, new RegExp(`^- #${id} `, 'm'));
  assert.ok(!existsSync(join(repoMany, '.git', 'MERGE_HEAD')));
  assert.equal(sh(repoMany, 'status', '--porcelain').trim(), '', 'nothing left half-merged');
  const shas = await Promise.all(ids.map(async id => (await c.item(id)).item.merge_sha as string));
  assert.equal(new Set(shas).size, N);
  for (const id of ids) assert.equal((await c.ok('GET', `/api/events?item_id=${id}&limit=200`)).events.filter((e: any) => e.type === 'item.merge_conflict' || e.type === 'item.merge_failed').length, 0);
  await waitFor('worktrees cleaned up', async () => {
    for (const id of ids) if ((await c.item(id)).item.worktree) return false;
    return true;
  });

  // Undo the two newest merges, newest first.
  const order = sh(repoMany, 'log', '--merges', '--format=%s', 'main').split('\n').filter(Boolean)
    .map(s => Number(/^Merge #(\d+):/.exec(s)?.[1])).filter(n => ids.includes(n));
  const [newest, second] = order;
  for (const id of [newest, second]) {
    await c.ok('POST', `/api/items/${id}/action`, { action: 'undo', note: 'not this one' });
    await c.waitState(id, 'undone');
  }
  const after = readFileSync(join(repoMany, 'MOCK_NOTES.md'), 'utf8');
  for (const id of ids) {
    if (id === newest || id === second) assert.doesNotMatch(after, new RegExp(`^- #${id} `, 'm'), `#${id} is gone after its undo`);
    else assert.match(after, new RegExp(`^- #${id} `, 'm'), `#${id} is still there`);
  }
  const subjects = sh(repoMany, 'log', '-2', '--format=%s', 'main').split('\n').filter(Boolean);
  assert.ok(subjects.every(s => s.startsWith('Revert')), 'two revert commits on top');
  const numbers = (await c.ok('GET', '/api/board')).numbers;
  assert.ok(numbers.undo_rate > 0);
});

test('a merge that conflicts goes back to the same session, leaves main clean, and gives up honestly when it never resolves', async () => {
  const c = box.client;
  const a = await c.launch({ project_id: 'clash', title: 'First note', body: 'add a note' });
  const b = await c.launch({ project_id: 'clash', title: 'Second note', body: 'add a note' });
  const [ca, cb] = await Promise.all([c.waitCard(a, 'merge'), c.waitCard(b, 'merge')]);
  await c.answer(ca.id, 'merge');
  await c.waitState(a, 'done');
  const mainAfterA = sh(repoClash, 'rev-parse', 'main').trim();

  // B touched the same lines: its merge conflicts and goes back to its own session.
  await c.answer(cb.id, 'merge');
  const conflict = await waitFor('the conflict event', async () =>
    (await c.ok('GET', `/api/events?item_id=${b}&limit=200`)).events.find((e: any) => e.type === 'item.merge_conflict'));
  assert.match(conflict.summary, /merge conflict in MOCK_NOTES\.md/);
  assert.equal(conflict.importance, 'notable');
  const clean = (): void => {
    assert.ok(!existsSync(join(repoClash, '.git', 'MERGE_HEAD')), 'no merge left in progress');
    assert.equal(sh(repoClash, 'status', '--porcelain').trim(), '', 'main checkout clean');
    assert.doesNotMatch(readFileSync(join(repoClash, 'MOCK_NOTES.md'), 'utf8'), /^(<<<<<<<|=======|>>>>>>>)/m, 'no conflict markers on main');
    assert.equal(sh(repoClash, 'rev-parse', 'main').trim(), mainAfterA, 'main is where A left it');
  };
  clean();

  // The practice teammate can't resolve it, so each try comes back with the same conflict.
  let rounds = 0;
  await waitFor(`#${b} to give up`, async () => {
    const d = await c.item(b);
    if (d.item.state === 'failed') return true;
    const card = (d.decisions ?? []).find((x: any) => x.kind === 'merge' && x.status === 'open');
    if (card) { rounds++; await c.answer(card.id, 'merge'); }
    return false;
  }, 20_000, 50);
  clean();
  const d = await c.item(b);
  const work = (d.runs as any[]).filter(r => r.role === 'builder' || r.role === 'retry').sort((x, y) => x.id - y.id);
  assert.equal(work.length, 3, 'three tries in all');
  assert.equal(work[1].resume_of, work[0].id, 'the first retry continues the same session');
  assert.equal(work[1].session_id, work[0].session_id);
  assert.ok(rounds >= 1);
  assert.match(d.item.result, /Gave up after 3 tries\. Last problem: merge conflict in MOCK_NOTES\.md/);
  assert.ok((await c.ok('GET', `/api/events?item_id=${b}&limit=200`)).events.some((e: any) => e.type === 'item.failed' && e.importance === 'notable'));
  assert.equal(sh(repoClash, 'log', '--merges', '--format=%s', 'main').split('\n').filter(x => x.startsWith(`Merge #${b}:`)).length, 0);
  // A fresh Retry from the owner starts the count again.
  const retried = await c.ok('POST', `/api/items/${b}/action`, { action: 'retry', note: 'rebase on main first' });
  assert.equal(retried.item.failures, 0);
  await c.ok('POST', `/api/items/${b}/action`, { action: 'cancel' });
});

test('a merge never throws away the owner\'s own uncommitted work in the main checkout', async () => {
  const c = box.client;
  // He has an edit staged and another unstaged in the main checkout.
  writeFileSync(join(repoB, 'README.md'), '# beta\n\nHis staged edit.\n');
  sh(repoB, 'add', 'README.md');
  writeFileSync(join(repoB, 'NOTES-LOCAL.md'), 'untracked scratch\n');
  const id = await c.launch({ project_id: 'beta', title: 'Merge beside his edit', body: 'add a note' });
  const card = await c.waitCard(id, 'merge');
  await c.answer(card.id, 'merge');
  await waitFor('the merge to land or come back', async () => (await c.stateOf(id)) === 'done' || (await c.ok('GET', `/api/events?item_id=${id}`)).events.some((e: any) => e.type === 'item.merge_failed'));
  assert.equal(readFileSync(join(repoB, 'README.md'), 'utf8'), '# beta\n\nHis staged edit.\n', 'his edit is still there');
  assert.match(sh(repoB, 'diff', '--cached', '--name-only'), /README\.md/, 'still staged');
  assert.equal(readFileSync(join(repoB, 'NOTES-LOCAL.md'), 'utf8'), 'untracked scratch\n');
  // Tidy up as he would.
  sh(repoB, 'reset', '-q', 'HEAD', 'README.md');
  sh(repoB, 'checkout', '--', 'README.md');
  if ((await c.stateOf(id)) !== 'done') await c.ok('POST', `/api/items/${id}/action`, { action: 'cancel' });
});
