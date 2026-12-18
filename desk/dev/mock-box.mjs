// The fake HQ box itself: data and behaviour, no transport. Shared by
// dev/mock-server.mjs (Node, real HTTP + SSE) and the desk's demo build
// (src/demo/, which answers fetch('/api/...') and EventSource in the browser).
// Plain JavaScript, no Node or DOM APIs, so it runs in both.
//
//   const box = createMockBox({ settings, empty, token, tickMs, newsTicks });
//   box.handle({ method, path, query, body, headers }) → { status, json | text, cookie? }
//   box.subscribe(afterId, ev => …) → unsubscribe   (the SSE stream, replay included)
//   box.stop()                                       (clears its timers)

export function createMockBox(opts = {}) {
  const TOKEN = opts.token || null;
  const TICK_MS = Number(opts.tickMs ?? 4000);
  const EMPTY = !!opts.empty;
  const NEWS_TICKS = Number(opts.newsTicks ?? 9); // a notable event every N ticks (0 = never)
  const startedAt = Date.now();
  const timers = new Set();
  const every = (fn, ms) => { const t = setInterval(fn, ms); t?.unref?.(); timers.add(t); return t; };
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  const settings = structuredClone(opts.settings ?? { owner_name: 'Vaan', timezone: 'America/Los_Angeles', teammates: [] });
  delete settings.$comment;
  settings.teammates ??= [];

  const now = () => new Date().toISOString();
  const minsAgo = m => new Date(Date.now() - m * 60_000).toISOString();
  const minsFromNow = m => new Date(Date.now() + m * 60_000).toISOString();

  // Turn a few more on so Launch has choices. A first-run box has only the pull
  // teammates (Duet) on, so Home shows its hint.
  for (const t of settings.teammates ?? []) {
    if (EMPTY) t.enabled = t.adapter === 'pull' && t.id === 'duet';
    else if (['grok-cli', 'grok-cloud', 'mock'].includes(t.id)) t.enabled = true;
  }
  const teammateName = id => settings.teammates.find(t => t.id === id)?.name ?? id;

  const clients = new Set();   // live stream listeners
  const deskRuns = new Set();  // runs started while the mock runs; these finish on their own
  const state = { paused: false, quiet: false, ownerSeenAt: minsAgo(200), lastVisitAt: minsAgo(250) };
  // hq.db backups on disk (newest first) and the routing guidance from the last weekly look.
  const dayName = d => `hq-${new Date(d).toISOString().slice(0, 10)}.db`;
  const backups = EMPTY ? [] : [0, 1, 2].map(i => ({ name: dayName(Date.now() - i * 86_400_000), bytes: 2_150_000 - i * 41_000, at: minsAgo(60 * (8 + 24 * i)) }));
  let routing = EMPTY ? null : {
    text: '- change work: prefer Grok CLI on composer-2.5 at medium for small, reversible changes. 40 of 48 merged, none undone, a third of the cost.\n- research work: prefer Duet on opus at high. 11 of 12 answered.\n- Keep Claude on opus at xhigh for anything that touches money in PM.',
    approved_at: minsAgo(60 * 24 * 3), decision_id: 12,
  };

  const projects = EMPTY ? [] : [
    {
      id: 'hq', name: 'HQ (this tool)', repo_path: '/srv/hq/repo', remote: 'origin', default_branch: 'main',
      checks: ['npm run typecheck', 'npm test'], merge: 'owner',
      brief: 'The company\'s own desk and switchboard. Make it the best way to run a team of AI teammates: fluid, fast, full strength, and pleasant to use.',
      notes: 'Desk is Vite + React. SSE replays on Last-Event-ID. Keep the deck keyboard-first.', paused: 0,
      created_at: minsAgo(60 * 24 * 3), updated_at: minsAgo(30),
    },
    {
      id: 'pm', name: 'PM', repo_path: '/srv/hq/repos/pm', remote: 'origin', default_branch: 'main',
      checks: ['npm test', 'npm run replay -- --quick'], merge: 'owner',
      brief: 'An honest score first. No number we can\'t reproduce from the frozen data.',
      notes: 'Frozen data pull waits on the Databento quote. Scorer v2 in progress.', paused: 0,
      created_at: minsAgo(60 * 24 * 10), updated_at: minsAgo(120),
    },
    {
      id: 'quiet', name: 'Quiet', repo_path: '/srv/hq/repos/quiet', remote: 'origin', default_branch: 'main',
      checks: ['./gradlew test', './gradlew lint'], merge: 'auto',
      brief: 'Get Quiet through Play review with 12 testers. Calm, never punishing.',
      notes: 'Play needs the disclosure before the accessibility prompt.', paused: 0,
      created_at: minsAgo(60 * 24 * 20), updated_at: minsAgo(400),
    },
  ];

  let nextItemId = 41, nextRunId = 300, nextDecisionId = 90, nextEventId = 1, nextNoteId = 500;
  const items = [], runs = [], decisions = [], events = [], notes = [];

  function mkItem(p) {
    const it = {
      id: nextItemId++, project_id: 'hq', parent_id: null, title: '', body: '', kind: 'change', state: 'new', source: 'owner',
      plan: null, teammate: null, model: null, effort: null, risks: [], outside_text: 0, branch: null, worktree: null,
      session_ref: null, attempts: 0, failures: 0, merge_sha: null, result: null, priority: 0, origin_id: null,
      created_at: minsAgo(30), updated_at: minsAgo(5), last_event_at: minsAgo(2),
      // mock-only fields used to build summaries
      _latest: '', _waiting: '', _diff: null,
      ...p,
    };
    items.push(it);
    return it;
  }

  function mkRun(p) {
    const r = {
      id: nextRunId++, item_id: 0, project_id: 'hq', teammate: 'claude', role: 'builder', adapter: 'claude',
      model_requested: 'opus', effort_requested: 'high', ran_as: null, status: 'succeeded', session_id: null, resume_of: null,
      pid: null, started_at: minsAgo(40), ended_at: minsAgo(10), last_output_at: minsAgo(10), cost_usd: 1.2, turns: 30,
      denials: [], result_text: null, handoff: null, log_path: 'logs/run.log', wheel: null, error: null, ...p,
    };
    runs.push(r);
    return r;
  }

  function mkDecision(p) {
    const d = {
      id: nextDecisionId++, item_id: null, project_id: null, kind: 'other', question: '', facts: '', options: [],
      default_key: null, risk: 'reversible', timeout_at: null, group_key: null, status: 'open', answer: null,
      answer_note: null, answered_via: null, asked_by: 'box', created_at: minsAgo(10), answered_at: null, ...p,
    };
    decisions.push(d);
    return d;
  }

  function mkNote(p) {
    const n = { id: nextNoteId++, project_id: null, item_id: null, run_id: null, author: 'box', kind: 'context', body: '', created_at: minsAgo(5), ...p };
    notes.push(n);
    return n;
  }

  function emit(e) {
    const ev = {
      id: nextEventId++, ts: now(), type: 'info', project_id: null, item_id: null, run_id: null,
      actor: 'box', summary: '', importance: 'info', data: {}, ...e,
    };
    events.push(ev);
    if (events.length > 2000) events.shift();
    for (const fn of clients) fn(ev);
    return ev;
  }
  function seedEvent(e, minutesAgo) {
    const ev = emit(e);
    ev.ts = minsAgo(minutesAgo);
    return ev;
  }

  // The merge card the box opens when he merged unverified work and its checks failed.
  function checksFailedCard(it, minutesAgo = 0) {
    for (const d of decisions) if (d.item_id === it.id && d.status === 'open' && ['merge', 'unverified'].includes(d.kind)) d.status = 'withdrawn';
    const d = mkDecision({
      item_id: it.id, project_id: it.project_id, kind: 'merge', group_key: 'merge', risk: 'reversible', default_key: null, created_at: minsAgo(minutesAgo),
      question: `The checks failed on #${it.id}, so I didn't merge it. Merge anyway?`,
      facts: [
        'Failed: npm test (exit 1, 7s)',
        'Last lines:',
        ' ✓ desk/src/lib/format.test.ts (12)',
        ' ✗ desk/src/pages/Login.test.tsx > shows the token field',
        '   AssertionError: expected "Your key" to be "Token"',
        '    at desk/src/pages/Login.test.tsx:18:31',
        ' Test Files  1 failed | 11 passed (12)',
        '      Tests  1 failed | 47 passed (48)',
        'It was unverified because steps were refused during the run, so these checks are the only proof it works.',
        'This change edits the tests the checks run: desk/src/pages/Login.test.tsx (a test file), package.json (its "scripts" changed). A pass here partly checks itself, so look at what changed in them.',
      ].join('\n'),
      options: [
        { key: 'fix', label: 'Send it back to fix', effect: 'the failing output goes to the same session' },
        { key: 'merge_anyway', label: 'Merge anyway', effect: 'merges into main without passing checks' },
        { key: 'look', label: "I'll look first", effect: 'leaves it as it is' },
      ],
    });
    it._waiting = 'you';
    return d;
  }

  // A plan card. `pick` is how the project was chosen when he didn't name one.
  function planCard(it, pick = null, why = '', minutesAgo = 0) {
    const pname = projects.find(p => p.id === it.project_id)?.name ?? it.project_id;
    const where = pick === 'planner' ? `In ${pname}: the planner picked it${why ? ` (${why})` : ''}, since you didn't name a project.`
      : pick === 'guessed' ? `In ${pname}: a guess (the most recently active project), since you didn't name one and no planner could pick.` : '';
    const pieces = it.plan?.pieces ?? [];
    const facts = [where, it.plan?.summary ?? '', ...pieces.map(p => `${teammateName(p.teammate)} (${p.model}, ${p.effort}): ${p.title}. Done when ${p.done_when}`), it.plan?.estimate ? `Estimate: ${it.plan.estimate}` : ''].filter(Boolean).join('\n');
    const elsewhere = pick ? projects.filter(p => p.id !== it.project_id).slice(0, 4).map(p => ({ key: `project:${p.id}`, label: `Put it in ${p.name}`, effect: 'the planner plans it again there' })) : [];
    return mkDecision({
      item_id: it.id, project_id: it.project_id, kind: 'plan', group_key: 'plan', risk: 'reversible', default_key: 'go', created_at: minsAgo(minutesAgo),
      timeout_at: pick === 'guessed' ? null : minsFromNow(2),
      question: pick ? `In ${pname}: go ahead with ${it.title}?` : `Go ahead with: ${it.title}?`, facts,
      options: [
        { key: 'go', label: 'Go', effect: 'the team starts on it' },
        { key: 'edit', label: 'Change the plan', effect: 'your note goes to the planner' },
        { key: 'answer', label: 'Just answer', effect: 'treat it as a question' },
        ...elsewhere,
      ],
    });
  }

  // The weekly look at who does what, as one card (or a quiet line when nothing would change).
  let lookItem = null;
  function weeklyLook(via) {
    for (const d of decisions) if (d.group_key === 'routing' && d.status === 'open') {
      d.status = 'withdrawn';
      emit({ type: 'decision.withdrawn', summary: `No longer needed: ${d.question} (a newer weekly look replaced it)`, data: { decision_id: d.id } });
    }
    lookItem = mkItem({ project_id: 'hq', title: 'Weekly look at who does what', body: 'The planner reads the team record and proposes changes.', kind: 'research', state: 'done', teammate: 'claude', model: 'opus', effort: 'high', source: 'system', created_at: now(), updated_at: now(), result: 'Proposed two changes; see the card.' });
    const d = mkDecision({
      item_id: lookItem.id, project_id: 'hq', kind: 'other', group_key: 'routing', asked_by: 'claude', default_key: null, risk: 'reversible', created_at: now(),
      question: 'Change who gets which work? 2 suggestions from this week\'s look',
      facts: [
        'Grok CLI on Composer keeps landing small changes cheaply; Grok 4.7 is better spent on UI work. Research stays with Duet.',
        '- change work to Grok CLI on composer-2.5 at medium: 40 of 48 merged, none undone, $0.31 a run against $0.88.',
        '- hunt work to Claude on opus at xhigh: both Friday bugs were found by Claude; Grok 4.7 missed one twice.',
        'The record, last 7 days:',
        '- Grok CLI · composer-2.5 · change: 48 runs, 40 merged, 0 undone, $0.31, 14m',
        '- Grok Build · grok-4.7 · change: 44 runs, 31 merged, 1 undone, $0.88, 22m',
        '- Claude · opus · change: 31 runs, 22 merged, 1 undone, $3.12, 48m',
      ].join('\n'),
      options: [
        { key: 'approve', label: 'Use this from now on', effect: 'the planner reads it every time it plans, until a later look replaces it' },
        { key: 'skip', label: 'Skip it', effect: 'nothing changes' },
      ],
    });
    emit({ type: 'decision.opened', project_id: 'hq', item_id: lookItem.id, actor: 'claude', importance: 'needs_owner', summary: d.question, data: { decision_id: d.id, via } });
  }

  function backUp(scheduled = false) {
    const at = now();
    const name = scheduled ? dayName(Date.now()) : `hq-${at.slice(0, 10)}-${at.slice(11, 19).replace(/:/g, '')}.db`;
    const b = { name, bytes: 2_150_000 + items.length * 900, at };
    backups.unshift(b);
    const removed = backups.length > 14 ? backups.splice(14).length : 0;
    emit({ type: 'backup.done', actor: scheduled ? 'box' : 'owner', summary: `Backed up the box's memory to ${name} (${(b.bytes / 1048576).toFixed(1)} MB, ${items.length} items)`, data: { path: `data/backups/${name}`, bytes: b.bytes, items: items.length, removed, scheduled } });
  }

  const DIFF_42 = `diff --git a/desk/src/pages/Deck.tsx b/desk/src/pages/Deck.tsx
index 3b1c2a1..8f9e0d2 100644
--- a/desk/src/pages/Deck.tsx
+++ b/desk/src/pages/Deck.tsx
@@ -12,9 +12,24 @@ export function Deck() {
   const [index, setIndex] = useState(0);
-  // TODO: keyboard
+  useEffect(() => {
+    const onKey = (e: KeyboardEvent) => {
+      if (isTyping(e)) return;
+      if (e.key === 'y') answerDefault();
+      if (e.key === 'n') skip();
+      if (e.key === 'j') move(1);
+      if (e.key === 'k') move(-1);
+    };
+    window.addEventListener('keydown', onKey);
+    return () => window.removeEventListener('keydown', onKey);
+  }, [answerDefault, skip, move]);
+
   return (
     <div className="deck">
-      <Card d={cards[index]} />
+      <Card d={cards[index]} big />
+      <p className="hint">y default · n not now · j/k move</p>
     </div>
   );
 }
diff --git a/desk/src/lib/keys.ts b/desk/src/lib/keys.ts
new file mode 100644
index 0000000..a1b2c3d
--- /dev/null
+++ b/desk/src/lib/keys.ts
@@ -0,0 +1,7 @@
+export function isTyping(e: KeyboardEvent): boolean {
+  const t = e.target as HTMLElement | null;
+  if (!t) return false;
+  if (t.isContentEditable) return true;
+  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
+}
+
diff --git a/desk/src/styles.css b/desk/src/styles.css
index 11aa22b..33cc44d 100644
--- a/desk/src/styles.css
+++ b/desk/src/styles.css
@@ -40,3 +40,6 @@
 .deck { max-width: 760px; }
-.hint { color: grey; }
+.hint { color: var(--muted); font-size: .85rem; }
+@media (max-width: 860px) {
+  .hint { display: none; }
+}
`;

  function bigDiff() {
    const out = [];
    for (let f = 0; f < 64; f++) {
      const path = `server/src/${['engine', 'api', 'adapters', 'store'][f % 4]}/file-${String(f).padStart(2, '0')}.ts`;
      const n = f === 0 ? 1800 : 6 + (f % 9) * 7;
      out.push(`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`, `@@ -1,${n} +1,${n} @@`);
      for (let i = 0; i < n; i++) {
        if (i % 3 === 0) out.push(`-import { thing${i} } from './thing${i}';`, `+import { thing${i} } from './thing${i}.ts';`);
        else out.push(` const line${i} = ${i};`);
      }
    }
    out.push('diff --git a/desk/public/icon.png b/desk/public/icon.png', 'index 3333333..4444444 100644', 'Binary files a/desk/public/icon.png and b/desk/public/icon.png differ');
    return out.join('\n') + '\n';
  }

  function seed() {
    const a = mkItem({
      project_id: 'pm', title: 'Earnings variant of the scorer', body: 'Try a variant of the scorer that weights earnings days less. Replay it on the frozen week.',
      state: 'running', teammate: 'claude', model: 'opus', effort: 'xhigh', attempts: 1, branch: 'hq/41-earnings-variant',
      created_at: minsAgo(70), _latest: 'replay 62%: scoring 2026-12-09', _waiting: 'replay',
    });
    mkRun({
      item_id: a.id, project_id: 'pm', teammate: 'claude', model_requested: 'opus', effort_requested: 'xhigh', status: 'running',
      started_at: minsAgo(64), ended_at: null, last_output_at: minsAgo(0.3), cost_usd: 2.41, turns: 58, session_id: 'sess_41a',
      ran_as: { model: 'claude-opus-5-5', effort: 'xhigh', permission_mode: 'acceptEdits', tools: 23, skills: 9, mcp_servers: [{ name: 'hq', status: 'connected' }, { name: 'github', status: 'connected' }], setting_sources: 'project', cwd: '/srv/hq/work/41', version: '2.4.1', warnings: [] },
      wheel: { kind: 'command', label: 'Resume this session in your terminal', value: 'ssh hq -t "cd /srv/hq/work/41 && claude --resume sess_41a --model opus --effort xhigh"' },
    });

    const b = mkItem({
      project_id: 'hq', title: 'Answer cards by keyboard', body: 'The deck should be keyboard-first: y for default, n for not now, j/k to move.',
      state: 'review', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', attempts: 1, branch: 'hq/42-deck-keys',
      created_at: minsAgo(180), _waiting: 'you', _diff: DIFF_42,
      plan: { kind: 'change', summary: 'Add keyboard answers to the deck. One piece, Grok 4.7 high (UI work).', pieces: [{ title: 'Deck keys', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', brief: 'Keyboard map on the deck page; never fire while typing.', done_when: 'y/n/j/k work in the deck and nowhere they would interfere with typing.', risks: [] }], estimate: '30 min, ~$1' },
    });
    mkRun({
      item_id: b.id, project_id: 'hq', teammate: 'grok-cloud', adapter: 'grok-cloud', model_requested: 'grok-4.7', effort_requested: 'high', status: 'succeeded',
      started_at: minsAgo(170), ended_at: minsAgo(140), cost_usd: 0.86, turns: 41, session_id: 'bc-77f2',
      ran_as: { model: 'grok-4.7', effort: 'high', permission_mode: 'auto', tools: 18, skills: 4, mcp_servers: [{ name: 'hq', status: 'connected' }], warnings: [] },
      handoff: {
        did: 'Added a keyboard map to the deck (y/n/j/k) and a small isTyping helper so keys never fire in inputs.',
        evidence: 'Unit tests for isTyping pass (4/4). Clicked through the deck in the cloud agent browser; screenshot in artifacts.',
        not_done: 'Phone swipe is not part of this change.',
        unsure: 'Whether batch approve should skip public cards (it does now).',
        next: 'Swipe on phone; shift-y batch with a second confirm for risky cards.',
        review_wanted: false, review_reason: 'UI only, reversible',
        follow_ups: [{ title: 'Swipe cards on the phone', body: 'Right = default, left = not now.', project: 'hq' }],
        lesson: 'Check isTyping before every page-level key handler.',
      },
      wheel: { kind: 'url', label: 'Open the Grok Build agent', value: 'https://grok.com/build/agents/bc-77f2' },
    });
    mkNote({ project_id: 'hq', item_id: b.id, author: 'box', kind: 'check', body: '$ npm run typecheck\n✓ no errors (3.1s)\n$ npm test\n✓ 48 passed, 0 failed (6.4s)', created_at: minsAgo(135) });
    mkNote({ project_id: 'hq', item_id: b.id, author: 'claude', kind: 'review', body: 'Reviewer: looks good. Keys never fire while typing and the deck handler checks the command bar first. "Enter" also opens the item, which is nice.', created_at: minsAgo(130) });
    mkNote({ project_id: 'hq', item_id: b.id, author: 'owner', kind: 'owner', body: 'Keep j/k the same everywhere: deck, Home, lists. I don\'t want to relearn keys per page.', created_at: minsAgo(160) });
    mkDecision({
      item_id: b.id, project_id: 'hq', kind: 'merge', question: 'Desk: merge "Answer cards by keyboard"?',
      facts: 'Checks green (48/48). Grok 4.7 high. Unsure: whether batch skips public cards.', group_key: 'merge',
      options: [{ key: 'merge', label: 'Merge', effect: 'Merges to main; Undo stays one tap away' }, { key: 'changes', label: 'Ask for changes' }, { key: 'later', label: 'Later' }],
      default_key: 'merge', risk: 'reversible', timeout_at: null, created_at: minsAgo(130),
    });

    const c = mkItem({
      project_id: 'pm', title: 'Scorer double-counts Fridays', body: 'PM\'s scorer seems to double count Friday closes. Find it, fix it, prove it.',
      state: 'stuck', teammate: 'grok-cli', model: 'grok-4.7', effort: 'high', attempts: 2, failures: 1, branch: 'hq/43-friday',
      created_at: minsAgo(240), last_event_at: minsAgo(52), _latest: 'running replay for 2026-12-05…', _waiting: 'no output for 52m',
    });
    mkRun({ item_id: c.id, project_id: 'pm', teammate: 'grok-cli', adapter: 'grok-cli', model_requested: 'grok-4.7', effort_requested: 'high', status: 'failed', started_at: minsAgo(230), ended_at: minsAgo(180), cost_usd: 0.4, turns: 22, error: 'checks failed: npm test (2 failing)', ran_as: { model: 'grok-4.7', effort: 'high', warnings: [] } });
    mkRun({ item_id: c.id, project_id: 'pm', teammate: 'grok-cli', adapter: 'grok-cli', model_requested: 'grok-4.7', effort_requested: 'high', status: 'running', resume_of: nextRunId - 1, started_at: minsAgo(70), ended_at: null, last_output_at: minsAgo(52), cost_usd: 0.31, turns: 12, ran_as: { model: 'grok-4.7', effort: 'high', warnings: [] }, wheel: { kind: 'command', label: 'Attach to the tmux session on the box', value: 'ssh hq -t tmux attach -t run-' + (nextRunId) } });

    const d = mkItem({
      project_id: 'quiet', title: 'Softer pause screen (best of 2)', body: 'Quiet\'s pause screen feels punishing, try two softer versions.',
      state: 'checking', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'xhigh', attempts: 2, branch: 'hq/44-pause-b',
      created_at: minsAgo(50), _latest: './gradlew test: 31/51', _waiting: 'checks 3/5',
    });
    mkRun({
      item_id: d.id, project_id: 'quiet', teammate: 'grok-cloud', adapter: 'grok-cloud', model_requested: 'grok-4.7', effort_requested: 'xhigh', status: 'succeeded',
      started_at: minsAgo(48), ended_at: minsAgo(20), cost_usd: 1.12, turns: 37,
      ran_as: { model: 'grok-4.7', effort: 'high', permission_mode: 'auto', tools: 16, skills: 2, mcp_servers: [{ name: 'hq', status: 'failed' }], warnings: ['Asked for effort xhigh; the agent loaded high', "Team tools (MCP 'hq') failed to connect: follow-ups could not be filed"] },
      handoff: { did: 'Version B: "Back tomorrow?" copy, softer colours, no countdown.', evidence: 'Emulator API 34 screenshots; unit tests 51/51 locally.', not_done: 'Real Pixel test.', unsure: 'Is "Back tomorrow?" OK for users who set hourly limits?', next: 'Send A and B to testers.', review_wanted: true, review_reason: 'User-facing copy' },
      wheel: { kind: 'url', label: 'Open the Grok Build agent (take its desktop)', value: 'https://grok.com/build/agents/bc-91aa' },
    });
    mkRun({ item_id: d.id, project_id: 'quiet', teammate: 'claude', model_requested: 'opus', effort_requested: 'xhigh', status: 'running', role: 'reviewer', started_at: minsAgo(6), ended_at: null, last_output_at: minsAgo(0.2), cost_usd: 0.22, turns: 6, ran_as: { model: 'claude-opus-5-5', effort: 'xhigh', permission_mode: 'plan', tools: 12, skills: 9, warnings: [] } });

    const e = mkItem({ project_id: 'quiet', title: 'Message the 12 testers about version B', body: 'Draft a note to the testers.', kind: 'ops', state: 'waiting_owner', teammate: 'muse', model: 'muse', effort: 'high', source: 'muse', risks: ['public'], created_at: minsAgo(25), _waiting: 'you (draft)' });
    mkDecision({
      item_id: e.id, project_id: 'quiet', kind: 'question', asked_by: 'muse', question: 'Quiet: send the tester note to all 12 testers?',
      facts: 'Muse drafted it: two screenshots, asks which pause screen feels kinder. Goes out by email from the Quiet address.',
      options: [{ key: 'send', label: 'Send it', effect: 'Emails 12 people' }, { key: 'edit', label: 'Let me edit' }, { key: 'no', label: 'Not yet' }],
      default_key: 'no', risk: 'public', created_at: minsAgo(20),
    });

    const f = mkItem({ project_id: 'pm', title: 'Frozen data pull (Databento)', body: 'Pull the frozen dataset for the honest score.', kind: 'ops', state: 'waiting_owner', risks: ['money'], created_at: minsAgo(300), _waiting: 'you' });
    mkDecision({
      item_id: f.id, project_id: 'pm', kind: 'question', question: 'PM: spend $96 of Databento credits on the frozen pull?',
      facts: 'Credits expire in January. Quote: $96 for 18 months of minute bars, 40 symbols.',
      options: [{ key: 'yes', label: 'Spend $96' }, { key: 'smaller', label: 'Smaller pull ($40)' }, { key: 'no', label: 'Not now' }],
      default_key: 'no', risk: 'money', created_at: minsAgo(290),
    });

    const g = mkItem({ project_id: 'hq', title: 'Clean up old worktrees', body: 'Disk is filling up.', kind: 'ops', state: 'waiting_owner', risks: ['irreversible'], created_at: minsAgo(15), _waiting: 'you' });
    mkDecision({
      item_id: g.id, project_id: 'hq', kind: 'question', question: 'Delete 14 worktrees older than 7 days (3.2 GB)?',
      facts: 'None has unmerged commits. Branches stay on the remote.',
      options: [{ key: 'delete', label: 'Delete them' }, { key: 'keep', label: 'Keep' }],
      default_key: 'delete', risk: 'irreversible', created_at: minsAgo(12),
    });

    mkDecision({
      project_id: 'hq', kind: 'other', question: 'Rotate the Grok Bot token?', facts: 'It was pasted in a log line yesterday (now scrubbed).',
      options: [{ key: 'rotate', label: 'Rotate now' }, { key: 'later', label: 'Later' }], default_key: 'rotate', risk: 'secrets', created_at: minsAgo(8),
    });

    const h = mkItem({ project_id: 'hq', title: 'Events API pagination', body: 'GET /api/events should page.', state: 'queued', teammate: 'claude', model: 'sonnet', effort: 'high', created_at: minsAgo(12), _waiting: 'a free slot' });
    void h;
    mkItem({ project_id: 'hq', title: 'Research: SSE vs websockets for the desk', body: 'Which is simpler and survives Tailscale Serve?', kind: 'research', state: 'done', teammate: 'duet', model: 'opus', effort: 'high', created_at: minsAgo(200), updated_at: minsAgo(90), result: 'SSE. One direction is all the desk needs, it reconnects with Last-Event-ID for free, and Tailscale Serve passes it through without extra config. Websockets only win if the desk starts sending a lot.' });
    const k = mkItem({ project_id: 'quiet', title: 'Disclosure screen before the accessibility prompt', body: 'Play rejected us for the missing disclosure.', state: 'done', teammate: 'claude', model: 'opus', effort: 'xhigh', created_at: minsAgo(400), updated_at: minsAgo(150), merge_sha: 'a1b2c3d', branch: 'hq/51-disclosure', result: 'Merged. 48/48 checks.' });
    mkRun({ item_id: k.id, project_id: 'quiet', teammate: 'claude', model_requested: 'opus', effort_requested: 'xhigh', status: 'succeeded', started_at: minsAgo(390), ended_at: minsAgo(330), cost_usd: 3.9, turns: 88, ran_as: { model: 'claude-opus-5-5', effort: 'xhigh', permission_mode: 'acceptEdits', tools: 23, skills: 9, mcp_servers: [{ name: 'hq', status: 'connected' }], warnings: [] }, handoff: { did: 'Disclosure screen shown before the accessibility settings prompt.', evidence: 'Emulator shots; 48/48 tests.', not_done: '', unsure: '', next: 'Resubmit to Play.', review_wanted: false } });
    mkItem({ project_id: 'pm', title: 'Data feed retry', body: 'Retry the data feed on 5xx.', state: 'failed', teammate: 'grok-cli', model: 'composer-2.5', effort: 'high', attempts: 4, failures: 4, created_at: minsAgo(500), _latest: 'gave up: npm test 2 failing after 4 tries' });
    const u = mkItem({ project_id: 'hq', title: 'Login screen polish', body: 'Make the login calmer.', state: 'unverified', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', attempts: 1, branch: 'hq/53-login', created_at: minsAgo(100), _latest: 'claimed done; 2 steps refused' });
    mkRun({ item_id: u.id, project_id: 'hq', teammate: 'grok-cloud', model_requested: 'grok-4.7', effort_requested: 'high', status: 'unverified', denials: ['Bash(npm test) — permission denied', 'WebFetch(https://fonts.googleapis.com) — blocked'], started_at: minsAgo(95), ended_at: minsAgo(80), cost_usd: 0.5, turns: 19, ran_as: { model: 'grok-4.7', effort: 'high', warnings: [] } });
    mkItem({ project_id: 'hq', title: 'Header counts on Home', body: 'Show counts in the header.', state: 'planning', teammate: 'claude', model: 'opus', effort: 'high', created_at: minsAgo(1), _latest: 'planner reading the desk code' });
    const m = mkItem({ project_id: 'quiet', title: 'Pause screen copy tweak', body: '', state: 'review', teammate: 'grok-cli', model: 'composer-2.5', effort: 'medium', branch: 'hq/55-copy', created_at: minsAgo(40), _waiting: 'you', _diff: 'diff --git a/app/src/main/res/values/strings.xml b/app/src/main/res/values/strings.xml\n--- a/app/src/main/res/values/strings.xml\n+++ b/app/src/main/res/values/strings.xml\n@@ -3,1 +3,1 @@\n-<string name="pause_title">Time\'s up.</string>\n+<string name="pause_title">Back tomorrow?</string>\n' });
    mkDecision({ item_id: m.id, project_id: 'quiet', kind: 'merge', question: 'Quiet: merge "Pause screen copy tweak"?', facts: 'Checks green (51/51). Composer 2.5 medium. 1 file, +1 −1.', group_key: 'merge', options: [{ key: 'merge', label: 'Merge' }, { key: 'changes', label: 'Ask for changes' }], default_key: 'merge', risk: 'reversible', timeout_at: minsFromNow(25), created_at: minsAgo(30) });
    mkItem({ project_id: 'hq', title: 'Toast position experiment', body: '', state: 'undone', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', merge_sha: 'ff00aa1', created_at: minsAgo(300), updated_at: minsAgo(100), result: 'Merged, then undone: covered the tab bar on phones.' });
    mkItem({ project_id: 'pm', title: 'Old idea: options flow', body: '', state: 'cancelled', created_at: minsAgo(800), updated_at: minsAgo(700) });
    const p = mkItem({ project_id: 'hq', title: 'Canary page: rerun golden items when a model changes', body: 'Make a canary page.', state: 'waiting_owner', created_at: minsAgo(4), _waiting: 'you (plan)',
      plan: { kind: 'change', summary: 'Two pieces: a canary runner in the box (Claude Opus high) and a page on the desk (Grok 4.7 high). Starts on its own in 2 min unless you say otherwise.', estimate: '~2h, ~$6', pieces: [
        { title: 'Canary runner', teammate: 'claude', model: 'opus', effort: 'high', brief: 'Rerun 5 golden items on a model/settings change; record outcomes.', done_when: 'A changed model triggers a canary run and its result shows on the item.', risks: [] },
        { title: 'Canary page', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', brief: 'List canary runs with pass/fail and diffs from last time.', done_when: 'Page renders real canary runs on phone and laptop.', risks: [], attempts: 2 },
      ] } });
    mkDecision({ item_id: p.id, project_id: 'hq', kind: 'plan', question: 'Desk: go with the canary plan?', facts: '2 pieces · Claude Opus high + Grok 4.7 high (best of 2) · ~2h, ~$6.', options: [{ key: 'go', label: 'Go', effect: 'Both pieces start now' }, { key: 'edit', label: 'Edit plan' }, { key: 'answer', label: 'Just answer' }], default_key: 'go', risk: 'reversible', timeout_at: minsFromNow(2), created_at: minsAgo(3) });

    mkNote({ project_id: 'quiet', item_id: d.id, author: 'claude', kind: 'review', body: 'Reviewer has concerns. The copy is kinder, but two things before testers see it:\n- "Back tomorrow?" is wrong for people with hourly limits; it should say when the limit actually resets.\n- The softer colours drop the contrast of the Resume button below 4.5:1 in dark mode.', created_at: minsAgo(4) });

    // Resting on a Claude usage limit: a wait, not a failure.
    const lw = mkItem({ project_id: 'pm', title: 'Nightly snapshot job', body: 'Snapshot the scorer inputs every night so the honest score can be replayed.', state: 'queued', teammate: 'claude', model: 'opus', effort: 'high', attempts: 1, branch: 'hq/58-snapshots', created_at: minsAgo(55), _waiting: 'Claude limit (resets 3:40 PM)', _latest: 'paused for the Claude usage limit' });
    mkRun({ item_id: lw.id, project_id: 'pm', teammate: 'claude', model_requested: 'opus', effort_requested: 'high', status: 'failed', started_at: minsAgo(50), ended_at: minsAgo(31), cost_usd: 1.07, turns: 24, error: 'limit: Claude usage limit reached; resets 3:40 PM', ran_as: { model: 'claude-opus-5-5', effort: 'high', permission_mode: 'acceptEdits', tools: 23, skills: 9, warnings: [] } });

    // A big change, to keep the diff viewer honest.
    mkItem({ project_id: 'hq', title: 'Move the box to type-stripped TypeScript', body: 'Run the box with Node\'s type stripping; drop the build step.', state: 'review', teammate: 'claude', model: 'opus', effort: 'xhigh', attempts: 1, branch: 'hq/59-strip-types', created_at: minsAgo(90), _waiting: 'the merge queue', _diff: bigDiff() });

    mkNote({ project_id: 'hq', author: 'grok-cloud', kind: 'lesson', body: 'Check isTyping before every page-level key handler.', created_at: minsAgo(140) });
    mkNote({ project_id: 'pm', author: 'claude', kind: 'lesson', body: 'Replays on the frozen week take ~40 min at xhigh; start them first, write code while they run.', created_at: minsAgo(600) });
    mkNote({ project_id: 'quiet', author: 'claude', kind: 'lesson', body: 'Play review wants the disclosure on its own screen, not a dialog.', created_at: minsAgo(330) });

    // Merged unverified work: its checks ran first and failed, so a card asks "merge anyway?".
    // It also edits the test its checks run.
    u.title = 'Login screen polish'; u._latest = 'checks failed before merging: npm test';
    mkNote({ project_id: 'hq', item_id: u.id, author: 'box', kind: 'check', body: 'This change edits the tests the checks run: desk/src/pages/Login.test.tsx (a test file), package.json (its "scripts" changed). A pass here partly checks itself, so look at what changed in them.', created_at: minsAgo(30) });
    mkNote({ project_id: 'hq', item_id: u.id, author: 'box', kind: 'check', body: 'Before merging (it was unverified):\n$ npm run typecheck\n✓ (4.0s)\n$ npm test\n✗ exit 1 (7.2s)\n  FAIL desk/src/pages/Login.test.tsx > shows the token field\n  Expected: "Token"  Received: "Your key"', created_at: minsAgo(6) });
    checksFailedCard(u, 6);

    // Checks held for the runner: the work is done, the checks wait for sudo to start them.
    const hc = mkItem({ project_id: 'quiet', title: 'Tester feedback form', body: 'A short in-app form for the 12 testers.', state: 'checking', teammate: 'grok-cli', model: 'composer-2.5', effort: 'medium', attempts: 1, branch: 'hq/61-feedback', created_at: minsAgo(35), _waiting: 'checks', _latest: '' });
    hc._latest = `#${hc.id}'s checks wait until the box can run them as hq-runner: sudo: a password is required`;
    mkRun({ item_id: hc.id, project_id: 'quiet', teammate: 'grok-cli', adapter: 'grok-cli', model_requested: 'composer-2.5', effort_requested: 'medium', status: 'succeeded', started_at: minsAgo(33), ended_at: minsAgo(14), cost_usd: 0.22, turns: 17, ran_as: { model: 'composer-2.5', effort: 'medium', user: 'hq-runner', warnings: [] }, handoff: { did: 'Added a 3-question feedback form behind the settings menu.', evidence: 'Unit tests pass locally (12/12).', not_done: '', unsure: 'Whether testers find it in settings.', next: 'Link it from the pause screen.', review_wanted: false } });

    // A follow-up filed from #42, pointing back at it.
    const fu = mkItem({ project_id: 'hq', title: 'Swipe cards on the phone', body: 'Right = default, left = not now.', source: 'teammate', state: 'queued', teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', origin_id: b.id, created_at: minsAgo(139), _waiting: 'a free slot' });
    void fu;

    // An ask that named no project: the box had to guess (no planner could run).
    const gq = mkItem({ project_id: 'quiet', title: 'Weekly digest of tester notes', body: 'Send me a weekly digest of what testers said.', state: 'waiting_owner', created_at: minsAgo(7), _waiting: 'you (plan)',
      plan: { kind: 'change', summary: 'One piece: a weekly job that gathers tester notes into one short email to you.', estimate: '~1h, ~$2', project_id: 'quiet', project_pick: 'guessed', pieces: [
        { title: 'Weekly tester digest', teammate: 'claude', model: 'sonnet', effort: 'high', brief: 'Collect tester notes from the week; one email, plain.', done_when: 'A digest arrives Monday with last week\'s notes.', risks: [] },
      ] } });
    planCard(gq, 'guessed', '', 6);

    // A little history for the timeline.
    for (const it of items) {
      seedEvent({ type: 'item.created', project_id: it.project_id, item_id: it.id, actor: it.source === 'owner' ? 'owner' : it.source, summary: `#${it.id} filed: ${it.title}` }, (Date.now() - Date.parse(it.created_at)) / 60000);
      if (it.teammate) seedEvent({ type: 'run.started', project_id: it.project_id, item_id: it.id, actor: it.teammate, summary: `${teammateName(it.teammate)} started on #${it.id} (${it.model} · ${it.effort})` }, Math.max(0, (Date.now() - Date.parse(it.created_at)) / 60000 - 3));
    }
    seedEvent({ type: 'item.checking', project_id: 'hq', item_id: b.id, summary: `Checking #${b.id}: npm run typecheck && npm test` }, 137);
    seedEvent({ type: 'checks.passed', project_id: 'hq', item_id: b.id, summary: `Checks passed on #${b.id}` }, 135);
    seedEvent({ type: 'item.checking', project_id: 'quiet', item_id: d.id, summary: `Checking #${d.id}: ./gradlew test && ./gradlew lint` }, 10);
    seedEvent({ type: 'item.attempt_failed', project_id: 'pm', item_id: c.id, summary: `#${c.id} try 1 didn't land: checks failed: npm test` }, 180);
    seedEvent({ type: 'item.stuck', project_id: 'pm', item_id: c.id, summary: '#43 has been quiet for 52m', importance: 'notable' }, 2);
    seedEvent({ type: 'run.progress', project_id: 'pm', item_id: a.id, actor: 'claude', summary: 'Claude Code: replay 61%: scoring 2026-12-08', data: { role: 'builder' } }, 1);
    seedEvent({ type: 'item.checks_edited', project_id: 'hq', item_id: u.id, summary: `#${u.id} edits the tests its checks run (2 files)`, data: { files: [{ path: 'desk/src/pages/Login.test.tsx', why: 'a test file' }, { path: 'package.json', why: 'its "scripts" changed' }] } }, 30);
    seedEvent({ type: 'item.checking', project_id: 'hq', item_id: u.id, actor: 'owner', summary: `Running the checks on #${u.id} before merging it, since it was never verified: npm run typecheck && npm test`, data: { before_merge: true } }, 7);
    seedEvent({ type: 'item.merge_checks_failed', project_id: 'hq', item_id: u.id, importance: 'notable', summary: `Didn't merge #${u.id}: the checks failed (npm test)`, data: { cmd: 'npm test', exit: 1 } }, 6);
    seedEvent({ type: 'item.checking', project_id: 'quiet', item_id: hc.id, summary: `Checking #${hc.id}: ./gradlew test && ./gradlew lint` }, 14);
    seedEvent({ type: 'item.waiting', project_id: 'quiet', item_id: hc.id, summary: hc._latest, data: { checks_held: true } }, 13);
    seedEvent({ type: 'runner.unavailable', importance: 'alarm', summary: 'Teammates can\'t start as hq-runner: sudo: a password is required. Their work waits.', data: { user: 'hq-runner' } }, 13);
    seedEvent({ type: 'item.created', project_id: 'hq', item_id: fu.id, actor: 'grok-cloud', summary: `#${fu.id} filed as a follow-up of #${b.id}: ${fu.title}` }, 139);
    seedEvent({ type: 'backup.done', summary: `Backed up the box's memory to ${backups[0]?.name} (2.1 MB, ${items.length} items)`, data: { path: `data/backups/${backups[0]?.name}`, bytes: backups[0]?.bytes, scheduled: true } }, 60 * 8);
    seedEvent({ type: 'routing.approved', actor: 'owner', summary: 'You approved the weekly look: the planner reads it every plan from now on', data: { guidance: routing?.text } }, 60 * 24 * 3);
  }
  if (!EMPTY) seed();

  // ---------------------------------------------------------------- views

  const OPEN_DECISION = id => decisions.find(d => d.item_id === id && d.status === 'open')?.id ?? null;

  function summary(it) {
    const run = runs.filter(r => r.item_id === it.id).sort((a, b) => b.id - a.id)[0];
    const active = ['running', 'checking', 'planning'].includes(it.state);
    const { _latest, _waiting, _diff, ...rest } = it;
    return {
      ...rest,
      project_name: projects.find(p => p.id === it.project_id)?.name ?? it.project_id,
      teammate_name: it.teammate ? teammateName(it.teammate) : null,
      waiting_on: _waiting,
      latest_line: _latest,
      running_for_s: active ? Math.round((Date.now() - Date.parse(run?.started_at ?? it.created_at)) / 1000) : null,
      ran_as_warning: runs.some(r => r.item_id === it.id && (r.ran_as?.warnings?.length ?? 0) > 0),
      open_decision_id: OPEN_DECISION(it.id),
    };
  }

  const today = () => new Date(new Date().toDateString()).getTime();

  function board() {
    const s = items.map(summary);
    const done = s.filter(i => ['done', 'undone'].includes(i.state) && Date.parse(i.updated_at) >= Math.min(today(), Date.now() - 12 * 3600_000));
    return {
      needs_you: decisions.filter(d => d.status === 'open').sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)),
      moving: s.filter(i => ['planning', 'running', 'checking', 'new'].includes(i.state)),
      waiting: s.filter(i => i.state === 'queued' || (i.state === 'review' && !i.open_decision_id)),
      stuck: s.filter(i => ['stuck', 'failed', 'unverified'].includes(i.state)),
      done_today: done,
      paused: state.paused,
      quiet: state.quiet,
      owner_present: Date.now() - Date.parse(state.ownerSeenAt) < 5 * 60_000,
      meters: {
        runs_today: runs.length,
        active_runs: runs.filter(r => r.status === 'running').length,
        cost_today_usd: runs.reduce((a, r) => a + (r.cost_usd ?? 0), 0),
        cost_week_usd: 61.37 + runs.reduce((a, r) => a + (r.cost_usd ?? 0), 0),
      },
      numbers: { pickup_minutes_median: 2.4, retries_per_change: 0.6, undo_rate: 0.05, owner_decisions_7d: 23 + decisions.filter(d => d.answered_via === 'desk').length },
    };
  }

  function detail(id) {
    const it = items.find(i => i.id === id);
    if (!it) return null;
    const diff = it._diff;
    let diffstat = null;
    if (diff) {
      const files = [];
      let cur = null;
      for (const line of diff.split('\n')) {
        const m = line.match(/^diff --git a\/.+ b\/(.+)$/);
        if (m) { cur = { path: m[1], added: 0, removed: 0 }; files.push(cur); continue; }
        if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
        if (line.startsWith('+')) cur.added++;
        else if (line.startsWith('-')) cur.removed++;
      }
      diffstat = { files, summary: `${files.length} file${files.length === 1 ? '' : 's'} changed` };
    }
    return {
      item: summary(it),
      project: projects.find(p => p.id === it.project_id),
      children: items.filter(c => c.parent_id === id).map(summary),
      runs: runs.filter(r => r.item_id === id),
      events: events.filter(e => e.item_id === id).slice().reverse().slice(0, 200),
      notes: notes.filter(n => n.item_id === id),
      decisions: decisions.filter(d => d.item_id === id),
      follow_ups: items.filter(c => c.origin_id === id).map(summary),
      diffstat,
    };
  }

  function team() {
    const record = [
      { teammate: 'claude', model: 'opus', kind: 'change', runs: 31, succeeded: 26, failed: 3, unverified: 2, merged: 22, undone: 1, review_asked: 9, review_skipped: 13, review_skipped_undone: 0, avg_cost_usd: 3.12, avg_minutes: 48 },
      { teammate: 'claude', model: 'sonnet', kind: 'review', runs: 19, succeeded: 19, failed: 0, unverified: 0, merged: 0, undone: 0, review_asked: 0, review_skipped: 0, review_skipped_undone: 0, avg_cost_usd: 0.41, avg_minutes: 7 },
      { teammate: 'grok-cloud', model: 'grok-4.7', kind: 'change', runs: 44, succeeded: 36, failed: 6, unverified: 2, merged: 31, undone: 1, review_asked: 4, review_skipped: 27, review_skipped_undone: 1, avg_cost_usd: 0.88, avg_minutes: 22 },
      { teammate: 'grok-cli', model: 'composer-2.5', kind: 'change', runs: 48, succeeded: 43, failed: 5, unverified: 0, merged: 40, undone: 0, review_asked: 1, review_skipped: 39, review_skipped_undone: 0, avg_cost_usd: 0.31, avg_minutes: 14 },
      { teammate: 'duet', model: 'opus', kind: 'research', runs: 12, succeeded: 11, failed: 1, unverified: 0, merged: 0, undone: 0, review_asked: 0, review_skipped: 0, review_skipped_undone: 0, avg_cost_usd: null, avg_minutes: 96 },
    ];
    return {
      teammates: settings.teammates.map(t => ({
        ...t,
        active_runs: runs.filter(r => r.teammate === t.id && r.status === 'running').length,
        queued: items.filter(i => i.teammate === t.id && i.state === 'queued').length,
      })),
      record,
      lessons: notes.filter(n => n.kind === 'lesson').sort((a, b) => b.id - a.id),
      routing,
    };
  }

  function since(ts) {
    const t = Date.parse(ts);
    const done = items.filter(i => ['done', 'undone'].includes(i.state) && Date.parse(i.updated_at) > t).map(summary);
    return {
      since: new Date(t).toISOString(),
      lines: EMPTY && !items.length ? [] : [
        `Shipped ${done.filter(i => i.merge_sha && i.state === 'done').length}: Quiet's disclosure screen merged (Claude Opus xhigh, 48/48 checks).`,
        'Duet answered "SSE vs websockets": SSE.',
        'PM\'s data-feed retry failed 4 times on Composer; it\'s on the stuck list.',
        'One merge was undone: the toast covered the tab bar on phones.',
        `${decisions.filter(d => d.status === 'open').length} decisions are waiting for you. Spend since you left: $11.40.`,
      ],
      done,
      needs_you: decisions.filter(d => d.status === 'open'),
      alarms: events.filter(e => e.importance === 'alarm' && Date.parse(e.ts) > t),
    };
  }

  function runLog(run) {
    const lines = [];
    lines.push(`[${run.started_at}] start ${run.teammate} model=${run.model_requested} effort=${run.effort_requested}`);
    lines.push(`[init] ${JSON.stringify(run.ran_as ?? {})}`);
    for (let i = 1; i <= 60; i++) lines.push(`[turn ${i}] ${['read file', 'edit file', 'run tests', 'think', 'grep'][i % 5]} ${['desk/src/pages/Deck.tsx', 'server/src/engine/hq.ts', 'npm test', '', 'isTyping'][i % 5]}`);
    if (run.denials.length) for (const d of run.denials) lines.push(`[denied] ${d}`);
    if (run.error) lines.push(`[error] ${run.error}`);
    if (run.handoff) lines.push('```handoff\n' + JSON.stringify(run.handoff, null, 2) + '\n```');
    lines.push(`[${run.ended_at ?? now()}] ${run.status}`);
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------- behaviour

  function setState(it, s, line) {
    it.state = s;
    it.updated_at = now();
    it.last_event_at = now();
    if (line !== undefined) it._latest = line;
  }

  function startRun(it, p = {}) {
    setState(it, 'running', 'starting…');
    it.attempts++;
    it._waiting = '';
    const r = mkRun({
      item_id: it.id, project_id: it.project_id, teammate: it.teammate ?? 'claude', model_requested: it.model ?? 'opus', effort_requested: it.effort ?? 'high',
      status: 'running', started_at: now(), ended_at: null, last_output_at: now(), cost_usd: 0, turns: 0,
      ran_as: { model: it.model ?? 'opus', effort: it.effort ?? 'high', permission_mode: 'acceptEdits', tools: 20, skills: 6, mcp_servers: [{ name: 'hq', status: 'connected' }], warnings: [] },
      wheel: { kind: 'command', label: 'Resume this session in your terminal', value: `ssh hq -t "claude --resume sess_${it.id}"` }, ...p,
    });
    deskRuns.add(r.id);
    emit({ type: 'run.started', project_id: it.project_id, item_id: it.id, run_id: r.id, actor: r.teammate, summary: `${teammateName(r.teammate)} started on #${it.id} (${r.model_requested} · ${r.effort_requested})` });
    return r;
  }

  function answerDecision(d, key, note, via) {
    d.status = 'answered';
    d.answer = key;
    d.answer_note = note ?? null;
    d.answered_via = via;
    d.answered_at = now();
    const label = d.options.find(o => o.key === key)?.label ?? key;
    emit({ type: 'decision.answered', project_id: d.project_id, item_id: d.item_id, actor: 'owner', summary: `You answered "${d.question}": ${label}`, data: { decision_id: d.id, key } });
    if (d.group_key === 'routing') {
      if (key === 'approve') {
        const changes = d.facts.split('\n').filter(l => l.startsWith('- ') && !/ runs, /.test(l));
        routing = { text: [...changes, note ? `From you: ${note}` : ''].filter(Boolean).join('\n'), approved_at: now(), decision_id: d.id };
        emit({ type: 'routing.approved', actor: 'owner', summary: 'You approved the weekly look: the planner reads it every plan from now on', data: { guidance: routing.text } });
      } else emit({ type: 'routing.skipped', actor: 'owner', summary: 'You skipped the weekly look; nothing changed' });
      return;
    }
    const it = items.find(i => i.id === d.item_id);
    if (!it) return;
    if (key.startsWith('project:')) {
      const to = key.slice('project:'.length);
      const from = it.project_id;
      it.project_id = to;
      if (it.plan) { it.plan.project_id = to; delete it.plan.project_pick; }
      emit({ type: 'item.moved', project_id: to, item_id: it.id, actor: 'owner', summary: `#${it.id} moved to ${projects.find(p => p.id === to)?.name ?? to}; the planner plans it again there`, data: { from, to } });
      setState(it, 'planning', 'planner reading the project brief');
      it._waiting = 'the planner';
      later(() => {
        if (it.state !== 'planning') return;
        setState(it, 'waiting_owner', '');
        it._waiting = 'you (plan)';
        const nd = planCard(it);
        emit({ type: 'decision.opened', project_id: it.project_id, item_id: it.id, actor: 'claude', summary: `Plan ready for #${it.id}`, importance: 'needs_owner', data: { decision_id: nd.id } });
      }, 2500);
      return;
    }
    if (key === 'merge_anyway') { doMerge(it, true); return; }
    if (key === 'fix') {
      mkNote({ project_id: it.project_id, item_id: it.id, author: 'box', kind: 'owner', body: 'Sent back with the failing checks: npm test (exit 1).' });
      startRun(it, { role: 'retry' });
      return;
    }
    if (key === 'look') return;  // stays as it is
    if (d.kind === 'plan' && key === 'go') {
      const pieces = it.plan?.pieces ?? [];
      if (pieces[0]) { it.teammate = pieces[0].teammate; it.model = pieces[0].model; it.effort = pieces[0].effort; }
      startRun(it);
    } else if (d.kind === 'plan' && key === 'answer') {
      setState(it, 'done', '');
      it.result = it.plan?.answer ?? 'Answered without starting work.';
    } else if (d.kind === 'merge' && key === 'merge') {
      doMerge(it);
    } else if (key === 'changes') {
      startRun(it, { role: 'retry' });
    } else if (['no', 'later', 'keep'].includes(key)) {
      setState(it, 'queued', it._latest);
      it._waiting = 'you said not yet';
    } else {
      setState(it, 'done', '');
      it.result = `Done: ${label}.`;
    }
  }

  function doMerge(it, anyway = false) {
    if (it.state === 'unverified' && !anyway) {
      // Never verified: the checks run first, and in the mock they fail (the test was edited).
      emit({ type: 'item.checking', project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `Running the checks on #${it.id} before merging it, since it was never verified: npm run typecheck && npm test`, data: { before_merge: true } });
      it._latest = 'running the checks before merging';
      later(() => {
        if (it.state !== 'unverified') return;
        it._latest = 'checks failed before merging: npm test';
        emit({ type: 'item.merge_checks_failed', project_id: it.project_id, item_id: it.id, importance: 'notable', summary: `Didn't merge #${it.id}: the checks failed (npm test)`, data: { cmd: 'npm test', exit: 1 } });
        const d = checksFailedCard(it);
        emit({ type: 'decision.opened', project_id: it.project_id, item_id: it.id, importance: 'needs_owner', summary: d.question, data: { decision_id: d.id } });
      }, 1800);
      return;
    }
    setState(it, 'done', '');
    it.merge_sha = Math.random().toString(16).slice(2, 9);
    it.result = 'Merged to main.';
    for (const d of decisions) if (d.item_id === it.id && d.status === 'open') { d.status = 'withdrawn'; }
    emit({ type: 'item.merged', project_id: it.project_id, item_id: it.id, actor: 'box', summary: `#${it.id} merged (${it.merge_sha})`, importance: 'notable' });
  }

  function itemAction(it, action, note) {
    switch (action) {
      case 'merge': doMerge(it); break;
      case 'merge_anyway':
        if (!['unverified', 'review', 'waiting_owner'].includes(it.state)) throw httpError(409, `#${it.id} is ${it.state}; nothing to merge`);
        doMerge(it, true);
        break;
      case 'changes':
        mkNote({ project_id: it.project_id, item_id: it.id, author: 'owner', kind: 'owner', body: note ?? '' });
        for (const d of decisions) if (d.item_id === it.id && d.status === 'open') d.status = 'withdrawn';
        startRun(it, { role: 'retry' });
        break;
      case 'undo':
        if (!it.merge_sha) throw httpError(409, 'nothing merged to undo');
        setState(it, 'undone', '');
        it.result = `Undone: revert of ${it.merge_sha} merged.`;
        emit({ type: 'item.undone', project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `#${it.id} undone`, importance: 'notable' });
        return it;
      case 'retry': startRun(it, { role: 'retry' }); break;
      case 'cancel':
        setState(it, 'cancelled', '');
        for (const r of runs) if (r.item_id === it.id && r.status === 'running') { r.status = 'cancelled'; r.ended_at = now(); }
        for (const d of decisions) if (d.item_id === it.id && d.status === 'open') d.status = 'withdrawn';
        break;
      case 'stop':
        for (const r of runs) if (r.item_id === it.id && r.status === 'running') { r.status = 'cancelled'; r.ended_at = now(); }
        setState(it, 'failed', 'Stopped by you');
        break;
      case 'reply':
        mkNote({ project_id: it.project_id, item_id: it.id, author: 'owner', kind: 'owner', body: note ?? '' });
        emit({ type: 'item.reply', project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `You: ${note}` });
        return it;
      case 'raise': it.priority++; break;
      case 'lower': it.priority--; break;
      default: throw httpError(400, 'unknown action');
    }
    emit({ type: `item.${action}`, project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `#${it.id}: ${action}${note ? ` — ${note}` : ''}` });
    return it;
  }

  function ask(text, project_id) {
    const question = /\?\s*$/.test(text.trim());
    const named = project_id ?? projects.find(p => new RegExp(`\\b${p.id}\\b|${p.name.split(' ')[0]}`, 'i').test(text))?.id;
    const picked = named ? null : (/quiet|tester|play|pause/i.test(text) ? 'quiet' : /score|scorer|replay|pm\b|trade/i.test(text) ? 'pm' : 'hq');
    const it = mkItem({
      project_id: named ?? picked ?? 'hq', title: text.split('\n')[0].slice(0, 80), body: text, state: 'planning', kind: question ? 'question' : 'change',
      teammate: 'claude', model: 'opus', effort: 'high', created_at: now(), updated_at: now(), last_event_at: now(), _latest: 'planner reading the project brief', _waiting: 'the planner',
    });
    emit({ type: 'item.created', project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `#${it.id} filed: ${it.title}` });
    later(() => {
      emit({ type: 'run.progress', project_id: it.project_id, item_id: it.id, actor: 'claude', summary: 'Claude Code: reading recent items and notes', data: { role: 'planner' } });
      it._latest = 'planner: reading recent items and notes';
    }, 1200);
    later(() => {
      if (it.state !== 'planning') return;
      if (question) {
        it.plan = { kind: 'question', summary: 'A question: answered from the notes, no work started.', answer: 'From the notes: the scorer dropped because the Friday double count was removed on Dec 15, which cut 3 fake wins. The honest number is lower and correct.', pieces: [] };
        setState(it, 'done', '');
        it.result = it.plan.answer;
        emit({ type: 'item.answered', project_id: it.project_id, item_id: it.id, actor: 'claude', summary: `#${it.id} answered`, importance: 'notable' });
        return;
      }
      it.plan = {
        kind: 'change', summary: `One piece for Grok 4.7 high (UI-shaped, reversible). Starts on its own in 2 min unless you answer.`, estimate: '~40 min, ~$1',
        pieces: [{ title: it.title, teammate: 'grok-cloud', model: 'grok-4.7', effort: 'high', brief: text, done_when: 'Works on phone and laptop; checks green.', risks: [] }],
        ...(picked ? { project_id: picked, project_pick: 'planner', project_why: picked === 'hq' ? 'it is about the desk' : picked === 'quiet' ? 'it is about the app and its testers' : 'it is about the scorer' } : {}),
      };
      setState(it, 'waiting_owner', '');
      it._waiting = 'you (plan)';
      if (picked) emit({ type: 'item.moved', project_id: it.project_id, item_id: it.id, actor: 'claude', summary: `The planner put #${it.id} in ${projects.find(p => p.id === picked)?.name ?? picked} (${it.plan.project_why})`, data: { from: null, to: picked } });
      const d = planCard(it, picked ? 'planner' : null, it.plan.project_why ?? '');
      emit({ type: 'decision.opened', project_id: it.project_id, item_id: it.id, actor: 'claude', summary: `Plan ready for #${it.id}`, importance: 'needs_owner', data: { decision_id: d.id } });
    }, 3500);
    return it;
  }

  function launch(b) {
    const it = mkItem({
      project_id: b.project_id, title: b.title, body: b.body ?? '', kind: b.kind ?? 'change', teammate: b.teammate, model: b.model, effort: b.effort,
      created_at: now(), updated_at: now(), state: 'queued',
    });
    emit({ type: 'item.created', project_id: it.project_id, item_id: it.id, actor: 'owner', summary: `#${it.id} launched: ${it.title}` });
    startRun(it);
    return it;
  }

  // Live activity: running items print progress; now and then something finishes.
  const PROGRESS = ['reading desk/src/pages/Item.tsx', 'editing server/src/engine/hq.ts', 'npm test: 31/48', 'npm test: 48/48 ✓', 'thinking about the handoff', 'replay 63%: scoring 2026-12-10', 'grep isTyping', 'writing the handoff'];
  let tick = 0;
  every(() => {
    tick++;
    if (state.paused) return;
    const live = items.filter(i => ['running', 'checking'].includes(i.state));
    if (!live.length) return;
    const it = live[tick % live.length];
    const line = PROGRESS[tick % PROGRESS.length];
    it._latest = line;
    it.last_event_at = now();
    const run = runs.filter(r => r.item_id === it.id && r.status === 'running').sort((a, b) => b.id - a.id)[0];
    if (run) { run.last_output_at = now(); run.turns = (run.turns ?? 0) + 1; run.cost_usd = Math.round(((run.cost_usd ?? 0) + 0.03) * 100) / 100; }
    emit({ type: 'run.progress', project_id: it.project_id, item_id: it.id, run_id: run?.id ?? null, actor: it.teammate ?? 'box', summary: `${teammateName(it.teammate ?? 'box')}: ${line}`, data: { role: run?.role ?? 'builder' } });
    // Runs started from the desk finish after a while and come back for review.
    if (run && deskRuns.has(run.id) && Date.now() - Date.parse(run.started_at) > 40_000) {
      run.status = 'succeeded';
      run.ended_at = now();
      run.handoff = { did: `Did: ${it.title}.`, evidence: 'Checks green locally (mock).', not_done: '', unsure: 'Nothing big (mock run).', next: 'Merge.', review_wanted: false };
      it.branch = it.branch ?? `hq/${it.id}`;
      it._diff = it._diff ?? `diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,2 @@\n # ${it.title}\n+Done by the mock.\n`;
      setState(it, 'review', '');
      it._waiting = 'you';
      const d = mkDecision({ item_id: it.id, project_id: it.project_id, kind: 'merge', question: `Merge "${it.title}"?`, facts: 'Checks green (mock).', group_key: 'merge', options: [{ key: 'merge', label: 'Merge' }, { key: 'changes', label: 'Ask for changes' }], default_key: 'merge', risk: 'reversible', created_at: now() });
      emit({ type: 'decision.opened', project_id: it.project_id, item_id: it.id, actor: 'box', summary: `#${it.id} ready to merge`, importance: 'needs_owner', data: { decision_id: d.id } });
    }
  }, TICK_MS);

  // Made-up news so the desk's toasts have something to show: the event types
  // the real engine sends (notable, needs_owner, alarm), every NEWS_TICKS ticks.
  let newsTick = 0;
  let newsCards = 0;
  const NEWS = [
    () => {
      const it = items.find(i => i.state === 'checking') ?? items.find(i => i.state === 'running');
      if (!it) return;
      emit({ type: 'review.done', project_id: it.project_id, item_id: it.id, actor: 'claude', importance: 'notable', summary: `Reviewer has concerns on #${it.id}: the Resume button loses contrast in dark mode`, data: { verdict: 'concerns' } });
    },
    () => {
      if (EMPTY && !projects.length) return;
      const parent = items.find(i => i.state === 'review') ?? items[0];
      if (!parent) return;
      const it = mkItem({ project_id: parent.project_id, parent_id: null, origin_id: parent.id, title: 'Follow-up: add a test for the empty deck', body: 'Spotted while building the deck keys.', source: 'teammate', state: 'queued', teammate: 'grok-cli', model: 'composer-2.5', effort: 'medium', created_at: now(), updated_at: now(), _waiting: 'a free slot' });
      emit({ type: 'item.created', project_id: it.project_id, item_id: it.id, actor: 'grok-cloud', importance: 'notable', summary: `New follow-up from Grok Build: ${it.title}` });
    },
    () => {
      const it = items.find(i => i.state === 'queued' && /limit/i.test(i._waiting));
      if (!it) return;
      emit({ type: 'item.waiting_long', project_id: it.project_id, item_id: it.id, actor: 'box', importance: 'notable', summary: `#${it.id} has waited 45m on the Claude limit; it resumes when the limit resets` });
    },
    () => {
      if (newsCards >= 2) return;
      const it = items.find(i => i.state === 'done' && i.kind === 'research');
      newsCards++;
      const d = mkDecision({
        item_id: it?.id ?? null, project_id: it?.project_id ?? 'hq', kind: 'question', asked_by: 'duet', created_at: now(),
        question: newsCards === 1 ? 'Desk: keep SSE and drop the websocket spike?' : 'Quiet: ask testers about version B by email or in-app?',
        facts: newsCards === 1 ? 'Duet found SSE covers everything the desk needs; the spike branch is 3 days old.' : 'Email reaches all 12; in-app only reaches the 7 on the latest build.',
        options: newsCards === 1 ? [{ key: 'drop', label: 'Drop the spike' }, { key: 'keep', label: 'Keep it around' }] : [{ key: 'email', label: 'Email' }, { key: 'inapp', label: 'In-app' }],
        default_key: newsCards === 1 ? 'drop' : null, risk: newsCards === 1 ? 'reversible' : 'public',
        timeout_at: newsCards === 1 ? minsFromNow(30) : null,
      });
      emit({ type: 'decision.opened', project_id: d.project_id, item_id: d.item_id, actor: 'duet', importance: 'needs_owner', summary: d.question, data: { decision_id: d.id } });
    },
    () => {
      const it = items.find(i => i.state === 'running');
      if (!it) return;
      emit({ type: 'run.ran_as_warning', project_id: it.project_id, item_id: it.id, actor: 'box', importance: 'notable', summary: `#${it.id} ran as something weaker than asked: effort high instead of xhigh` });
    },
    () => {
      emit({ type: 'teammate.quiet', actor: 'box', importance: 'alarm', summary: 'Grok CLI has been quiet for 25 minutes on #43; the box is restarting it' , project_id: 'pm', item_id: items.find(i => i.state === 'stuck')?.id ?? null });
    },
    () => {
      const it = items.find(i => i.state === 'done' && i.merge_sha);
      if (!it) return;
      emit({ type: 'push.failed', project_id: it.project_id, item_id: it.id, actor: 'box', importance: 'notable', summary: `Merged #${it.id} locally, but the push to origin failed (network); retrying in 5m` });
    },
  ];
  if (NEWS_TICKS > 0) {
    every(() => {
      newsTick++;
      if (newsTick % NEWS_TICKS !== 0) return;
      NEWS[(newsTick / NEWS_TICKS - 1) % NEWS.length]();
    }, TICK_MS);
  }

  function httpError(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
  }
  function authed(headers = {}) {
    if (!TOKEN) return true;
    if (headers.authorization === `Bearer ${TOKEN}`) return true;
    return /(?:^|;\s*)hq_session=ok(?:;|$)/.test(headers.cookie ?? '');
  }

  const routes = [];
  const route = (method, pattern, fn) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, fn });
  };

  route('POST', '/api/login', ctx => {
    const { body } = ctx;
    if (!TOKEN) return { ok: true, dev: true };
    if (body.token !== TOKEN) throw httpError(401, 'wrong token');
    ctx.cookie = 'hq_session=ok; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000';
    return { ok: true };
  });
  route('POST', '/api/logout', ctx => { ctx.cookie = 'hq_session=; Path=/; Max-Age=0'; return { ok: true }; });
  route('GET', '/api/me', () => ({ owner_name: settings.owner_name, timezone: settings.timezone, present: true }));
  route('POST', '/api/presence', () => {
    if (Date.now() - Date.parse(state.ownerSeenAt) > 30 * 60_000) state.lastVisitAt = state.ownerSeenAt;
    state.ownerSeenAt = now();
    return { ok: true };
  });
  route('GET', '/api/board', () => board());
  route('POST', '/api/ask', ({ body }) => {
    if (typeof body.text !== 'string' || !body.text.trim()) throw httpError(400, 'text is empty');
    if (body.project_id && !projects.some(p => p.id === body.project_id)) throw httpError(404, `no project "${body.project_id}"`);
    const it = ask(body.text, body.project_id || undefined);
    const { _latest, _waiting, _diff, ...item } = it;
    return { item };
  });
  route('POST', '/api/launch', ({ body }) => {
    for (const k of ['project_id', 'teammate', 'model', 'effort', 'title']) if (!body[k]) throw httpError(400, `${k} is missing`);
    if (!projects.some(p => p.id === body.project_id)) throw httpError(404, `no project "${body.project_id}"`);
    const it = launch(body);
    const { _latest, _waiting, _diff, ...item } = it;
    return { item };
  });
  route('GET', '/api/items', ({ query }) => {
    let list = items.slice().sort((a, b) => b.id - a.id);
    if (query.get('project_id')) list = list.filter(i => i.project_id === query.get('project_id'));
    if (query.get('state')) { const s = query.get('state').split(','); list = list.filter(i => s.includes(i.state)); }
    return { items: list.slice(0, Number(query.get('limit') ?? 100)).map(summary) };
  });
  route('GET', '/api/items/:id', ({ params }) => {
    const d = detail(Number(params.id));
    if (!d) throw httpError(404, 'item not found');
    return d;
  });
  route('GET', '/api/items/:id/diff', ({ params }) => {
    const it = items.find(i => i.id === Number(params.id));
    if (!it) throw httpError(404, 'item not found');
    return { patch: it._diff ?? '' };
  });
  route('POST', '/api/items/:id/action', ({ params, body }) => {
    const it = items.find(i => i.id === Number(params.id));
    if (!it) throw httpError(404, 'item not found');
    itemAction(it, body.action, body.note);
    const { _latest, _waiting, _diff, ...item } = it;
    return { item };
  });
  route('GET', '/api/decisions', ({ query }) => {
    const s = query.get('status');
    return { decisions: decisions.filter(d => !s || d.status === s) };
  });
  route('POST', '/api/decisions/batch', ({ body }) => {
    const answered = [], skipped = [];
    for (const id of body.ids ?? []) {
      const d = decisions.find(x => x.id === Number(id));
      if (!d) { skipped.push({ id, reason: 'not found' }); continue; }
      if (d.status !== 'open') { skipped.push({ id, reason: `already ${d.status}` }); continue; }
      if (!d.default_key) { skipped.push({ id, reason: 'no default answer' }); continue; }
      if (d.risk !== 'reversible' && !body.confirm_risky) { skipped.push({ id, reason: `${d.risk}: answer it on its own` }); continue; }
      answerDecision(d, d.default_key, null, 'desk');
      answered.push(d.id);
    }
    return { answered, skipped };
  });
  route('POST', '/api/decisions/:id/answer', ({ params, body }) => {
    const d = decisions.find(x => x.id === Number(params.id));
    if (!d) throw httpError(404, 'decision not found');
    if (d.status !== 'open') throw httpError(409, `this card is already ${d.status}`);
    if (!d.options.some(o => o.key === body.key)) throw httpError(400, `unknown choice "${body.key}"`);
    answerDecision(d, body.key, body.note, 'desk');
    return { decision: d };
  });
  route('GET', '/api/projects', () => ({ projects }));
  route('POST', '/api/projects', ({ body }) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(body.id ?? '')) throw httpError(400, 'id must be a short slug: lowercase letters, digits, - or _');
    if (projects.some(p => p.id === body.id)) throw httpError(409, `project "${body.id}" already exists`);
    if (!body.name) throw httpError(400, 'name is empty');
    const p = { repo_path: null, remote: null, default_branch: 'main', checks: [], merge: 'owner', brief: '', notes: '', paused: 0, created_at: now(), updated_at: now(), ...body };
    projects.push(p);
    emit({ type: 'project.created', project_id: p.id, actor: 'owner', summary: `New project: ${p.name}` });
    return { project: p };
  });
  route('PATCH', '/api/projects/:id', ({ params, body }) => {
    const p = projects.find(x => x.id === params.id);
    if (!p) throw httpError(404, 'project not found');
    const allowed = ['name', 'repo_path', 'remote', 'default_branch', 'checks', 'merge', 'brief', 'notes', 'paused'];
    for (const k of allowed) if (k in body) p[k] = body[k];
    p.updated_at = now();
    emit({ type: 'project.updated', project_id: p.id, actor: 'owner', summary: `Project ${p.name} updated`, data: { fields: Object.keys(body) } });
    return { project: p };
  });
  route('GET', '/api/team', () => team());
  route('GET', '/api/runs', ({ query }) => {
    let list = runs.slice().sort((a, b) => b.id - a.id);
    if (query.get('teammate')) list = list.filter(r => r.teammate === query.get('teammate'));
    if (query.get('item_id')) list = list.filter(r => r.item_id === Number(query.get('item_id')));
    return { runs: list.slice(0, Number(query.get('limit') ?? 50)) };
  });
  route('GET', '/api/runs/:id', ({ params }) => {
    const r = runs.find(x => x.id === Number(params.id));
    if (!r) throw httpError(404, 'run not found');
    return { run: r };
  });
  route('GET', '/api/runs/:id/log', ({ params, query }) => {
    const r = runs.find(x => x.id === Number(params.id));
    if (!r) throw httpError(404, 'run not found');
    const tail = Number(query.get('tail') ?? 400);
    const text = runLog(r).split('\n').slice(-tail).join('\n');
    return { $text: text };
  });
  route('GET', '/api/since', ({ query }) => since(query.get('ts') ?? state.lastVisitAt));
  route('POST', '/api/control', ({ body }) => {
    switch (body.action) {
      case 'pause': state.paused = true; break;
      case 'resume': state.paused = false; break;
      case 'quiet': state.quiet = true; break;
      case 'normal': state.quiet = false; break;
      case 'restart': break;
      case 'backup': later(() => backUp(false), 800); break;
      case 'weekly_look': later(() => weeklyLook('owner'), 1500); break;
      default: throw httpError(400, 'unknown action');
    }
    emit({ type: `control.${body.action}`, actor: 'owner', summary: `You chose ${body.action}`, importance: body.action === 'pause' ? 'notable' : 'info' });
    return { paused: state.paused, quiet: state.quiet };
  });
  route('GET', '/api/backups', () => ({
    dir: '/srv/hq/app/data/backups', enabled: true, time: '03:30', keep: 14,
    backups: backups.map(b => ({ ...b })), failed_at: null,
  }));
  route('GET', '/api/events', ({ query }) => {
    let list = events.slice().reverse();
    if (query.get('after_id')) list = list.filter(e => e.id > Number(query.get('after_id')));
    if (query.get('item_id')) list = list.filter(e => e.item_id === Number(query.get('item_id')));
    return { events: list.slice(0, Number(query.get('limit') ?? 100)) };
  });
  route('GET', '/api/settings', () => ({
    settings,
    secrets_set: { HQ_OWNER_TOKEN: !!TOKEN, GROKBOT_WEBHOOK_URL: true, GROKBOT_TOKEN: true, GROK_API_KEY: true, TELEGRAM_BOT_TOKEN: false, TELEGRAM_CHAT_ID: false, GITHUB_TOKEN: true, GITHUB_WEBHOOK_SECRET: false, HQ_MCP_TOKEN_DUET: true, HQ_MCP_TOKEN_MUSE: false },
  }));
  route('GET', '/health', () => ({ ok: true, version: 'mock', uptime_s: Math.round((Date.now() - startedAt) / 1000), paused: state.paused }));

  async function handle({ method, path, query = new URLSearchParams(), body = {}, headers = {} }) {
    if (path !== '/api/login' && path !== '/health' && !authed(headers)) return { status: 401, json: { error: 'sign in first' } };
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = path.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const ctx = { params, body: body ?? {}, query, headers, cookie: undefined };
      try {
        const out = await r.fn(ctx);
        if (out && typeof out === 'object' && '$text' in out) return { status: 200, text: out.$text, cookie: ctx.cookie };
        return { status: 200, json: out, cookie: ctx.cookie };
      } catch (err) {
        return { status: err.status ?? 500, json: { error: err.message ?? 'internal error' } };
      }
    }
    return { status: 404, json: { error: 'no such route' } };
  }

  // The live stream: replays what came after afterId (as Last-Event-ID does),
  // then hands over every new event until unsubscribed.
  function subscribe(afterId, fn) {
    if (Number.isInteger(afterId)) for (const ev of events.filter(e => e.id > afterId).slice(-500)) fn(ev);
    clients.add(fn);
    return () => clients.delete(fn);
  }

  function stop() {
    for (const t of timers) { clearInterval(t); clearTimeout(t); }
    timers.clear();
    clients.clear();
  }

  return { handle, subscribe, stop, authed };
}
