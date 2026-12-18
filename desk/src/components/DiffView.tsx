// A plain unified-diff viewer: one collapsible block per file, +/- coloured.
import { useMemo, useState } from 'react';

interface FilePatch { path: string; added: number; removed: number; lines: string[] }

export function parsePatch(patch: string): FilePatch[] {
  const files: FilePatch[] = [];
  let cur: FilePatch | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      cur = { path: m ? m[1] : line.slice(11), added: 0, removed: 0, lines: [] };
      files.push(cur);
      continue;
    }
    if (!cur) {
      if (!line.trim()) continue;
      cur = { path: '(patch)', added: 0, removed: 0, lines: [] };
      files.push(cur);
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      if (line.startsWith('+++ ') && cur.path === '(patch)') cur.path = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (/^(index |new file mode|deleted file mode|similarity index|rename (from|to) |old mode|new mode)/.test(line)) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
    cur.lines.push(line);
  }
  return files;
}

export function DiffView({ patch }: { patch: string }) {
  const files = useMemo(() => parsePatch(patch), [patch]);
  if (!patch.trim()) return <p className="empty">No changes against the default branch.</p>;
  return (
    <div className="diff">
      {files.map((f, i) => <FileBlock key={`${f.path}-${i}`} f={f} startOpen={files.length <= 3} />)}
    </div>
  );
}

function FileBlock({ f, startOpen }: { f: FilePatch; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <div className="diff-file">
      <button className="diff-file-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span aria-hidden>{open ? '▾' : '▸'}</span>
        <span className="mono">{f.path}</span>
        <span className="push add">+{f.added}</span>
        <span className="del">−{f.removed}</span>
      </button>
      {open && (
        <pre className="diff-body"><code>
          {f.lines.map((l, i) => {
            const cls = l.startsWith('+') ? 'ln-add' : l.startsWith('-') ? 'ln-del' : l.startsWith('@@') ? 'ln-hunk' : 'ln';
            return <span key={i} className={cls}>{l || ' '}{'\n'}</span>;
          })}
        </code></pre>
      )}
    </div>
  );
}
