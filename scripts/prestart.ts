// Runs before the box starts (the systemd unit's ExecStartPre): rebuilds the
// desk when its sources are newer than desk/dist, for example after the box
// merged a change to itself and restarted. Never stops the box from starting:
// on any failure the previous desk stays, the reason goes to the journal and to
// <data_dir>/desk-build.json, and the box puts it on the timeline when it's up.
//
//   node --disable-warning=ExperimentalWarning scripts/prestart.ts
import { join } from 'node:path';
import { loadSettings, ROOT } from '../server/src/config.ts';
import { prepareDesk } from '../server/src/deskbuild.ts';

try {
  const settings = loadSettings();
  const r = prepareDesk(join(ROOT, 'desk'), join(settings.data_dir, 'desk-build.json'));
  if (!r.ok) console.error(`desk: ${r.reason}\n${r.output}`);
  else console.log(`desk: ${r.built ? `rebuilt (${r.reason})` : r.reason}`);
} catch (err) {
  console.error('desk: the pre-start check failed; starting with the desk as it is', err);
}
process.exit(0);
