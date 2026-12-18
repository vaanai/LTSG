// One item as a row in a lane: state colour, who and what model, age, what it
// waits on, the latest line. "Peek" opens the last line and a reply box without
// leaving Home.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorText } from '../api/client';
import type { ItemSummary } from '../api/types';
import { ago, dur, stateTone } from '../lib/format';
import { useUi } from '../lib/ui';
import { StatePill, WhoTag } from './bits';

export function ItemChip({ item, now, showProject = false }: { item: ItemSummary; now: number; showProject?: boolean }) {
  const [peek, setPeek] = useState(false);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const { toast } = useUi();
  const stuck = item.state === 'stuck';
  const age = item.running_for_s != null ? dur(item.running_for_s) : ago(item.created_at, now);

  const send = async () => {
    const note = reply.trim();
    if (!note) return;
    setSending(true);
    try {
      await api.itemAction(item.id, 'reply', note);
      setReply('');
      toast(`Sent to #${item.id}`, 'good');
    } catch (err) {
      toast(errorText(err), 'bad');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`chip tone-edge-${stateTone(item.state)}${stuck ? ' chip-stuck' : ''}`}>
      <div className="chip-main">
        <Link to={`/items/${item.id}`} className="chip-title">
          <span className="muted">#{item.id}</span> {item.title}
        </Link>
        <div className="chip-meta">
          <StatePill state={item.state} />
          {showProject && <span className="muted">{item.project_name}</span>}
          <WhoTag who={item.teammate_name ?? item.teammate} model={item.model} effort={item.effort} warn={item.ran_as_warning} />
          {item.waiting_on && <span className="waiting">waits on <b>{item.waiting_on}</b></span>}
          <span className="muted push">{age}</span>
        </div>
        {item.latest_line && !peek && <p className="chip-line" title={item.latest_line}>{item.latest_line}</p>}
      </div>
      <button
        className="icon-btn"
        onClick={() => setPeek(p => !p)}
        aria-expanded={peek}
        aria-label={peek ? `Close peek on #${item.id}` : `Peek at #${item.id}`}
        title="Peek and reply"
      >{peek ? '▾' : '▸'}</button>
      {peek && (
        <div className="chip-peek">
          <p className="chip-line full">{item.latest_line || <span className="muted">No progress line yet.</span>}</p>
          <form className="row" onSubmit={e => { e.preventDefault(); send(); }}>
            <input
              value={reply}
              onChange={e => setReply(e.target.value)}
              placeholder="Steer or reply (goes to whoever has it)"
              aria-label={`Reply to #${item.id}`}
            />
            <button className="btn btn-small" disabled={sending || !reply.trim()}>Send</button>
            <Link className="btn btn-small btn-quiet" to={`/items/${item.id}`}>Open</Link>
          </form>
        </div>
      )}
    </div>
  );
}
