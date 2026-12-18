// A plain unified-diff viewer that stays quick on big changes: one block per
// file, collapsed unless the change is small; a file draws its lines only when
// opened, and only a few hundred at a time ("show more"); a long file list
// shows the first files and the rest on request.
import { useMemo, useState } from 'react';

export interface FilePatch { path: string; added: number; removed: number; lines: string[]; binary: boolean }

export function parsePatch(patch: string): FilePatch[] {
  const files: FilePatch[] = [];
  let cur: FilePatch | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      cur = { path: m ? m[1] : line.slice(11), added: 0, removed: 0, lines: [], binary: false };
      files.push(cur);
      continue;
    }
    if (!cur) {
      if (!line.trim()) continue;
      cur = { path: '(patch)', added: 0, removed: 0, lines: [], binary: false };
      files.push(cur);
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      if (line.startsWith('+++ ') && cur.path === '(patch)') cur.path = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (/^(index |new file mode|deleted file mode|similarity index|rename (from|to) |old mode|new mode)/.test(line)) continue;
    if (/^Binary files .* differ$/.test(line)) { cur.binary = true; cur.lines.push(line); continue; }
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
    cur.lines.push(line);
  }
  // A trailing newline leaves an empty last line; drop it so counts read right.
  for (const f of files) while (f.lines.length && f.lines[f.lines.length - 1] === '') f.lines.pop();
  return files;
}

const LINE_STEP = 400;       // lines drawn per file before "show more"
const FILE_STEP = 40;        // file blocks drawn before "show more files"
const SMALL_FILE = 300;      // a small change opens by itself
const SMALL_COUNT = 3;

export function DiffView({ patch }: { patch: string }) {
  const files = useMemo(() => parsePatch(patch), [patch]);
  const small = files.length <= SMALL_COUNT && files.every(f => f.lines.length <= SMALL_FILE);
  const [open, setOpen] = useState<Set<number>>(() => new Set(small ? files.map((_, i) => i) : []));
  const [shownFiles, setShownFiles] = useState(FILE_STEP);

  if (!patch.trim()) return <p className="empty">No changes against the default branch.</p>;

  const added = files.reduce((a, f) => a + f.added, 0);
  const removed = files.reduce((a, f) => a + f.removed, 0);
  const visible = files.slice(0, shownFiles);
  const toggle = (i: number) => setOpen(s => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const allOpen = visible.every((_, i) => open.has(i));

  return (
    <div className="diff">
      <div className="diff-tools row small">
        <span className="muted">{files.length} {files.length === 1 ? 'file' : 'files'} · <span className="add">+{added}</span> <span className="del">−{removed}</span></span>
        {files.length > 1 && (
          <button className="btn btn-small btn-quiet push" onClick={() => setOpen(allOpen ? new Set() : new Set(visible.map((_, i) => i)))}>
            {allOpen ? 'Collapse all' : 'Expand all'}
          </button>
        )}
      </div>
      {visible.map((f, i) => <FileBlock key={`${f.path}-${i}`} f={f} open={open.has(i)} onToggle={() => toggle(i)} />)}
      {files.length > shownFiles && (
        <button className="btn btn-small" onClick={() => setShownFiles(n => n + FILE_STEP)}>
          Show {Math.min(FILE_STEP, files.length - shownFiles)} more files ({files.length - shownFiles} left)
        </button>
      )}
    </div>
  );
}

function FileBlock({ f, open, onToggle }: { f: FilePatch; open: boolean; onToggle: () => void }) {
  const [limit, setLimit] = useState(LINE_STEP);
  const shown = open ? f.lines.slice(0, limit) : [];
  const left = f.lines.length - shown.length;
  return (
    <div className="diff-file">
      <button className="diff-file-head" onClick={onToggle} aria-expanded={open}>
        <span aria-hidden>{open ? '▾' : '▸'}</span>
        <span className="mono diff-path">{f.path}</span>
        {f.binary && <span className="tag">binary</span>}
        <span className="push add">+{f.added}</span>
        <span className="del">−{f.removed}</span>
      </button>
      {open && (
        <>
          <pre className="diff-body"><code>
            {shown.map((l, i) => {
              const cls = l.startsWith('+') ? 'ln-add' : l.startsWith('-') ? 'ln-del' : l.startsWith('@@') ? 'ln-hunk' : 'ln';
              return <span key={i} className={cls}>{l || ' '}{'\n'}</span>;
            })}
          </code></pre>
          {left > 0 && (
            <div className="diff-more row small">
              <span className="muted">{left} more {left === 1 ? 'line' : 'lines'} in this file</span>
              <button className="btn btn-small" onClick={() => setLimit(n => n + LINE_STEP)}>Show {Math.min(LINE_STEP, left)} more</button>
              {left > LINE_STEP && <button className="btn btn-small btn-quiet" onClick={() => setLimit(f.lines.length)}>Show all</button>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
