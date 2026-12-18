// Watchdog: run by a cron job or systemd timer, outside the box, every few
// minutes. If the box's /health fails twice in a row, or its heartbeat goes
// stale, it texts the owner on the Telegram alarm bot. It says so once per
// outage, and again when the box is back.
//
//   node --disable-warning=ExperimentalWarning scripts/watchdog.ts
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadSettings, loadSecrets } from '../server/src/config.ts';
import { sendTelegram } from '../server/src/integrations/alarm.ts';

interface State { fails: number; alerted: boolean; last_error: string }

const settings = loadSettings();
const secrets = loadSecrets();
const stateFile = join(settings.data_dir, 'watchdog.json');

function readState(): State {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')) as State; } catch { return { fails: 0, alerted: false, last_error: '' }; }
}

function writeState(s: State): void {
  mkdirSync(settings.data_dir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(s));
}

async function checkHealth(): Promise<string | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${settings.port}/health`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return `health answered HTTP ${res.status}`;
    const body = await res.json() as { ok?: boolean };
    if (!body.ok) return 'health says not ok';
  } catch (err) {
    return `health check failed (${err instanceof Error ? err.message : 'error'})`;
  }
  return checkHeartbeat();
}

// The port can answer while the box's own loop is wedged; the heartbeat catches that.
function checkHeartbeat(): string | null {
  const dbPath = join(settings.data_dir, 'hq.db');
  if (!existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM kv WHERE key = 'heartbeat_at'").get() as { value?: string } | undefined;
      if (!row?.value) return null;
      const ageMin = (Date.now() - Date.parse(row.value)) / 60_000;
      const limit = Math.max(1, settings.alarm.heartbeat_minutes) * 3;
      return ageMin > limit ? `heartbeat is ${Math.round(ageMin)} minutes old` : null;
    } finally {
      db.close();
    }
  } catch {
    return null; // can't read the database; the health check already covers "is it up"
  }
}

async function tell(text: string): Promise<void> {
  if (!secrets.telegramBotToken || !secrets.telegramChatId) {
    console.error(`watchdog: ${text} (Telegram not set up, so nobody was told)`);
    return;
  }
  const ok = await sendTelegram(secrets.telegramBotToken, secrets.telegramChatId, text);
  if (!ok) console.error('watchdog: could not reach Telegram');
}

async function main(): Promise<void> {
  const state = readState();
  const problem = await checkHealth();
  const desk = settings.public_url.replace(/\/+$/, '') + '/';
  if (problem) {
    state.fails++;
    state.last_error = problem;
    if (state.fails >= 2 && !state.alerted) {
      await tell(`HQ is down: ${problem}, twice in a row. The team has stopped until it's back.\n${desk}`);
      state.alerted = true;
    }
  } else {
    if (state.alerted) await tell(`HQ is back up.\n${desk}`);
    state.fails = 0;
    state.alerted = false;
    state.last_error = '';
  }
  writeState(state);
}

main().catch(err => {
  console.error('watchdog failed', err instanceof Error ? err.message : err);
  process.exit(1);
});
