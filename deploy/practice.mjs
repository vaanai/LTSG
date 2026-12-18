#!/usr/bin/env node
// Switches a settings file between practice mode and real teammates.
//
//   node deploy/practice.mjs on  [settings file] [playground folder]
//   node deploy/practice.mjs off [settings file]
//
// on:  turns the practice teammate on and Claude Code off, so nothing is spent,
//      and adds a "Playground" project backed by a scratch git repo, so you can
//      watch the whole loop: plan card, run, checks, merge card, merge, undo.
// off: turns Claude Code back on and the practice teammate off. The Playground
//      project stays (it's harmless); pause it on the desk if it's in the way.
//
// Defaults: settings file ./hq.settings.json (copied from the example if it's
// missing), playground ./data/playground. Restart the box after running this.
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [mode, fileArg, playArg] = process.argv.slice(2);
if (mode !== 'on' && mode !== 'off') {
  console.error('Say "on" or "off": node deploy/practice.mjs on [settings file] [playground folder]');
  process.exit(2);
}
const file = resolve(fileArg ?? join(root, 'hq.settings.json'));
if (!existsSync(file)) {
  copyFileSync(join(root, 'config', 'hq.settings.example.json'), file);
  console.log(`Made ${file} from the example.`);
}
const s = JSON.parse(readFileSync(file, 'utf8'));
const find = id => (s.teammates ?? []).find(t => t.id === id);
const mock = find('mock');
const claude = find('claude');
if (!mock) { console.error(`No practice teammate ("mock") in ${file}. Copy it from config/hq.settings.example.json.`); process.exit(1); }

if (mode === 'on') {
  mock.enabled = true;
  if (claude) claude.enabled = false;
  const play = resolve(playArg ?? join(root, 'data', 'playground'));
  if (!existsSync(join(play, '.git'))) {
    mkdirSync(play, { recursive: true });
    const git = args => execFileSync('git', args, { cwd: play, stdio: 'ignore' });
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(play, 'README.md'), '# Playground\n\nA scratch repo for trying the desk. Nothing here matters.\n');
    git(['add', 'README.md']);
    git(['-c', 'user.name=HQ', '-c', 'user.email=hq@localhost', 'commit', '-q', '-m', 'Start the playground']);
    console.log(`Made a scratch repo at ${play}.`);
  }
  s.projects = (s.projects ?? []).filter(p => p.id !== 'play');
  s.projects.push({
    id: 'play', name: 'Playground', repo_path: play, remote: null, default_branch: 'main',
    checks: ['git log -1 --oneline'], merge: 'owner',
    brief: 'A scratch repo for trying the desk with the practice teammate. Nothing here matters.',
  });
  console.log('Practice mode on: the practice teammate is on, Claude Code is off.');
  console.log('Restart the box, then pick "Playground" in the command bar\'s project menu.');
  console.log('Words in your ask steer the practice teammate: mock:fail, mock:deny, mock:review, mock:followup, mock:question.');
} else {
  mock.enabled = false;
  if (claude) claude.enabled = true;
  console.log('Practice mode off: Claude Code is on, the practice teammate is off. Restart the box.');
}
writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
