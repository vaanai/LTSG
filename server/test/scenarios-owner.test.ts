// Scenarios around the owner and the doors that face the outside, over HTTP:
//  - an outside push to main (a signed GitHub webhook) opens a card that keeps
//    it by default; the box's own pushes (a merge, a revert) never open one
//  - Grok Bot reads numbered choices, answers a card by number, pauses,
//    resumes and undoes through its own routes
//  - what Grok Bot is told depends on whether the owner is at the desk and on
//    quiet mode; alarms always go
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startBox, makeRepo, guardPath, sh, waitFor, tempDir, cleanup, BOT, DUET, HOOK_SECRET } from './helpers/scenario.ts';
import type { Box, Reply } from './helpers/scenario.ts';

process.env.HQ_MOCK_DELAY_MS = '30';

let dir: string;
let box: Box;
let repo: string;
let bare: string;
let outside: string; // someone else's clone

before(async () => {
  dir = tempDir('hq-scn-owner-');
  guardPath(dir);
  ({ repo, bare } = makeRepo(dir, 'web', { remote: true, union: true }) as { repo: string; bare: string });
  outside = join(dir, 'outside');
  execFileSync('git', ['clone', '-q', bare, outside]);
  sh(outside, 'config', 'user.name', 'Someone Else');
  sh(outside, 'config', 'user.email', 'else@example.com');
  box = await startBox(dir, {
    projects: [{ id: 'web', name: 'Web', repo_path: repo, remote: 'origin', checks: ['test -f MOCK_NOTES.md'] }],
    settings: {
      github: { enabled: true, bot_login: '', label: 'hq', repos: { 'acme/web': 'web' } },
      owner_present_minutes: 0.05, // 3 s, so "he stepped away" doesn't take long to test
    },
    grokbotHook: true,
  });
});

after(async () => {
  await box?.stop();
  cleanup(dir);
});

// ---- GitHub ----

async function hook(event: string, payload: unknown, secret = HOOK_SECRET): Promise<Reply> {
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const res = await fetch(`${box.client.base}/hooks/github`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': sig }, body: raw,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, json, text };
}

function pushPayload(before: string, after: string, sender: string, commits = 1): unknown {
  return {
    ref: 'refs/heads/main', before, after, forced: false, deleted: false,
    repository: { full_name: 'acme/web', default_branch: 'main' },
    sender: { login: sender }, pusher: { name: sender },
    commits: Array.from({ length: commits }, (_, i) => ({ id: `c${i}` })), head_commit: { message: 'outside change' },
  };
}

function pushFromOutside(file: string): { before: string; after: string } {
  sh(outside, 'pull', '-q', '--ff-only', 'origin', 'main');
  const before = sh(outside, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(outside, file), `${file} from outside\n`);
  sh(outside, 'add', file);
  sh(outside, 'commit', '-q', '-m', `outside: ${file}`);
  sh(outside, 'push', '-q', 'origin', 'main');
  return { before, after: sh(outside, 'rev-parse', 'HEAD').trim() };
}

const otherCards = async (): Promise<any[]> =>
  ((await box.client.ok('GET', '/api/decisions?status=open&limit=500')).decisions as any[]).filter(d => d.kind === 'other' && /outside push/.test(d.question));

test('an outside push to main opens a card that keeps it by default; the box\'s own pushes never do', async () => {
  const c = box.client;
  // Wrong signature: refused, nothing happens.
  const forged = await hook('push', pushPayload('a'.repeat(40), 'b'.repeat(40), 'mallory'), 'not-the-secret');
  assert.equal(forged.status, 401);
  assert.equal((await otherCards()).length, 0);

  // Someone pushes to main outside the box.
  const p1 = pushFromOutside('OUTSIDE_1.md');
  const r1 = await hook('push', pushPayload(p1.before, p1.after, 'someone'));
  assert.equal(r1.status, 200, r1.text);
  assert.ok(r1.json.event_id);
  const card = await waitFor('the outside-push card', async () => (await otherCards())[0]);
  assert.equal(card.default_key, 'keep', 'keeping it is the default');
  assert.equal(card.risk, 'reversible');
  assert.equal(card.project_id, 'web');
  assert.deepEqual(card.options.map((o: any) => o.key), ['revert', 'keep']);
  // He keeps it: nothing is reverted.
  await c.answer(card.id, 'keep');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(sh(bare, 'rev-parse', 'main').trim(), p1.after);

  // The box merges its own work and pushes: GitHub's report of that push opens no card.
  const id = await c.launch({ project_id: 'web', title: 'Box change', body: 'add a note' });
  const merge = await c.waitCard(id, 'merge');
  await c.answer(merge.id, 'merge');
  await c.waitState(id, 'done');
  const mergeSha = (await c.item(id)).item.merge_sha as string;
  await waitFor('the merge pushed', () => sh(bare, 'rev-parse', 'main').trim() === mergeSha);
  assert.doesNotThrow(() => sh(repo, 'merge-base', '--is-ancestor', p1.after, 'main'), 'the outside commit was kept under the merge');
  const own = await hook('push', pushPayload(p1.after, mergeSha, 'the-box-account'));
  assert.equal(own.status, 200);
  assert.equal(own.json.ignored, 'pushed by the box');
  assert.equal((await otherCards()).length, 0);

  // Another outside push, and this time he reverts it.
  const p2 = pushFromOutside('OUTSIDE_2.md');
  await hook('push', pushPayload(p2.before, p2.after, 'someone'));
  const card2 = await waitFor('the second outside-push card', async () => (await otherCards())[0]);
  const reverted = waitFor('push.reverted', async () => (await c.ok('GET', '/api/events?limit=200')).events.find((e: any) => e.type === 'push.reverted'));
  await c.answer(card2.id, 'revert');
  await reverted;
  const head = sh(bare, 'rev-parse', 'main').trim();
  assert.notEqual(head, p2.after);
  assert.match(sh(bare, 'log', '-1', '--format=%s', 'main'), /^Revert/);
  assert.equal(sh(bare, 'ls-tree', '--name-only', 'main').split('\n').includes('OUTSIDE_2.md'), false);
  // ...and the revert the box pushed is its own: no card for it.
  const back = await hook('push', pushPayload(p2.after, head, 'the-box-account'));
  assert.equal(back.json.ignored, 'pushed by the box');
  assert.equal((await otherCards()).length, 0);

  // A push to another branch isn't about main.
  const side = await hook('push', { ...(pushPayload(p2.after, head, 'someone') as object), ref: 'refs/heads/feature' });
  assert.equal(side.json.ignored, 'not the default branch');
});

// ---- Grok Bot ----

const bot = (method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> =>
  box.client.call(method, `/api/bot${path}`, method === 'POST' ? body ?? {} : undefined, BOT);

test('Grok Bot: numbered choices, answering by number hits the right card, pause, resume and undo', async () => {
  const c = box.client;
  const first = await c.tool(DUET, 'ask_owner', { project_id: 'web', question: 'Which colour for the button?', options: [{ key: 'red', label: 'Red' }, { key: 'blue', label: 'Blue' }, { key: 'green', label: 'Green' }], default_key: 'red' });
  const second = await c.tool(DUET, 'ask_owner', { project_id: 'web', question: 'Ship on Friday?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] });

  const needs = await bot('GET', '/needs-me');
  assert.equal(needs.status, 200);
  const text: string = needs.json.text;
  for (const d of [first, second]) assert.match(text, new RegExp(`^#${d.id} `, 'm'), `card #${d.id} is numbered in the text`);
  assert.match(text, /1\. Red \(default\)\s+2\. Blue\s+3\. Green/);
  assert.match(text, /1\. Yes\s+2\. No/);
  assert.match(text, /\d+ things need you:/);
  assert.match(text, /https:\/\/hq\.test\//);

  // "Number 3 on the colour one."
  const ans = await bot('POST', '/answer', { decision_id: first.id, choice: 3 });
  assert.equal(ans.status, 200, ans.text);
  assert.equal(ans.json.decision.answer, 'green');
  assert.equal(ans.json.decision.answered_via, 'grokbot');
  assert.match(ans.json.text, /Green/);
  const still = (await c.ok('GET', '/api/decisions?status=open&limit=500')).decisions.find((d: any) => d.id === second.id);
  assert.equal(still?.status, 'open', 'the other card is untouched');
  const after = await bot('GET', '/needs-me');
  assert.doesNotMatch(after.json.text, new RegExp(`#${first.id} `));
  assert.match(after.json.text, new RegExp(`#${second.id} `));
  // Asking twice, or a number that isn't there.
  const again = await bot('POST', '/answer', { decision_id: first.id, choice: 1 });
  assert.equal(again.status, 200);
  assert.match(again.json.text, /already answered \(Green\)/);
  assert.equal((await bot('POST', '/answer', { decision_id: second.id, choice: 3 })).status, 400);
  assert.equal((await bot('POST', '/answer', { decision_id: second.id, choice: 2 })).json.decision.answer, 'no');
  // The answer is on the record for the teammate who asked.
  assert.ok(box.hq.store.listNotes({ project_id: 'web', kind: 'owner' }).some(n => /Which colour/.test(n.body) && /Green/.test(n.body)));

  // Pause through Grok Bot: new work waits; resume lets it go.
  const paused = await bot('POST', '/control', { action: 'pause' });
  assert.equal(paused.json.paused, true);
  assert.match(paused.json.text, /Paused/);
  assert.equal((await c.get('/health')).json.paused, true);
  const said = await bot('POST', '/say', { text: 'Add the footer note', project_id: 'web' });
  assert.equal(said.status, 200, said.text);
  const sid = said.json.item.id as number;
  assert.equal(said.json.item.source, 'grokbot');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(await c.stateOf(sid), 'new', 'nothing is planned while paused');
  assert.equal((await bot('POST', '/control', { action: 'resume' })).json.paused, false);
  const card = await c.waitCard(sid, 'merge');
  await (await bot('POST', '/answer', { decision_id: card.id, key: 'merge' }));
  await c.waitState(sid, 'done');

  // "Undo that": the last merge goes.
  const undo = await bot('POST', '/undo', {});
  assert.equal(undo.status, 200, undo.text);
  assert.equal(undo.json.item.id, sid);
  assert.match(undo.json.text, new RegExp(`Undoing #${sid}`));
  await c.waitState(sid, 'undone');
  assert.match(sh(repo, 'log', '-1', '--format=%s', 'main'), /^Revert/);
  assert.equal((await bot('POST', '/undo', { item_id: sid })).status, 409, 'undoing twice is refused');
  assert.equal((await bot('POST', '/undo', { item_id: 999999 })).status, 404);
});

// ---- the owner at the desk, away, and quiet ----

async function present(): Promise<void> { await box.client.ok('POST', '/api/presence'); }
async function away(): Promise<void> {
  await waitFor('the owner to count as away', async () => (await box.client.ok('GET', '/api/me')).present === false, 10_000, 100);
}
const postsSince = (t: number): any[] => box.posts.filter(p => p.at >= t).map(p => p.body);
const settle = (): Promise<void> => new Promise(r => setTimeout(r, 300));

test('Grok Bot hears cards only while he is away, quiet holds notable news, alarms always go', async () => {
  const c = box.client;
  await away();

  // Away: a card goes to Grok Bot, with its numbered choices, signed.
  let t = Date.now();
  const q1 = await c.tool(DUET, 'ask_owner', { project_id: 'web', question: 'Away question?', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], default_key: 'b' });
  const told = await waitFor('Grok Bot told about the card', () => box.posts.find(p => p.at >= t && p.body?.decision?.id === q1.id));
  assert.equal(told.signed, true);
  assert.equal(told.body.importance, 'needs_owner');
  assert.deepEqual(told.body.decision.choices.map((x: any) => x.n), [1, 2]);
  assert.equal(told.body.decision.default, 2);
  assert.equal(told.body.reply_with, 'POST /api/bot/answer');

  // At the desk: cards and news stay on the desk.
  await present();
  t = Date.now();
  const q2 = await c.tool(DUET, 'ask_owner', { project_id: 'web', question: 'Desk question?', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] });
  const id = await c.launch({ project_id: 'web', title: 'Answer while present', body: 'mock:question', kind: 'research' });
  await present();
  await c.waitState(id, 'done');
  await settle();
  assert.deepEqual(postsSince(t).filter(b => b.importance !== 'alarm').map(b => b.text), [], 'nothing but alarms while he is at the desk');

  // An alarm still goes while he is at the desk: a teammate's tool that isn't signed in.
  await present();
  t = Date.now();
  const login = await c.launch({ project_id: 'web', title: 'Needs a sign-in', body: 'mock:login mock:question', kind: 'research' });
  const alarm = await waitFor('the sign-in alarm posted', () => box.posts.find(p => p.at >= t && p.body?.importance === 'alarm' && p.body?.event?.type === 'login.needed'));
  assert.equal(alarm.signed, true);
  // Clear the hold so the rest of the box keeps working.
  await c.ok('POST', '/api/control', { action: 'resume' });
  await c.waitState(login, 'done');

  // Away and quiet: notable news is held back, cards still come, alarms still come.
  await away();
  await c.ok('POST', '/api/bot/control', { action: 'quiet' }, BOT);
  t = Date.now();
  const quietId = await c.launch({ project_id: 'web', title: 'Quiet answer', body: 'mock:question', kind: 'research' });
  await c.waitState(quietId, 'done'); // item.answered is notable
  const q3 = await c.tool(DUET, 'ask_owner', { project_id: 'web', question: 'Quiet question?', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] });
  const login2 = await c.launch({ project_id: 'web', title: 'Needs a sign-in again', body: 'mock:login mock:question', kind: 'research' });
  await waitFor('the card and the alarm', () => postsSince(t).some(b => b.decision?.id === q3.id) && postsSince(t).some(b => b.importance === 'alarm' && b.event?.type === 'login.needed'));
  await c.ok('POST', '/api/control', { action: 'resume' });
  await c.waitState(login2, 'done');
  await settle();
  assert.deepEqual(postsSince(t).filter(b => b.importance === 'notable').map(b => b.text), [], 'quiet mode holds notable news');
  assert.ok(!postsSince(t).some(b => b.event?.item_id === quietId), 'nothing about the quiet answer went out');
  // The news is still on the desk.
  assert.ok((await c.ok('GET', `/api/events?item_id=${quietId}`)).events.some((e: any) => e.type === 'item.answered' && e.importance === 'notable'));

  // Back to normal: notable news flows again.
  await c.ok('POST', '/api/bot/control', { action: 'normal' }, BOT);
  t = Date.now();
  const loud = await c.launch({ project_id: 'web', title: 'Loud answer', body: 'mock:question', kind: 'research' });
  await c.waitState(loud, 'done');
  await waitFor('notable news posted again', () => postsSince(t).some(b => b.importance === 'notable' && b.event?.item_id === loud));

  for (const d of [q1, q2, q3]) await c.answer(d.id, 'a');
});
