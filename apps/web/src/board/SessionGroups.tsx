import { useState } from 'react';
import { Link } from 'react-router-dom';
import { askButtonLabel } from '../lib/ask';
import { AskAgent } from './AskAgent';
import type { BoardFinished } from '../lib/board';
import { FINISHED_FOLD_OVER, finishedStatus, type BoardGroup } from '../lib/boardNeeds';
import { sessionTitle } from '../lib/sessions';
import { SessionCard } from './SessionCard';

/* B-085 / B-100: compact dispatch cards laid out side by side (wrapping), grouped under their epic ("Epic #n: …"), then
   "Other sessions"; no headings without an epic. B-104: each heading carries the progress of its group, and the sessions
   that ended stay below the cards as one-line rows (folded when there are more than three), so an epic shows all of its work. */

function FinishedRow({ f }: { f: BoardFinished }) {
  const st = finishedStatus(f);
  // B-102 (D-173): a failed / stopped session can be asked about right here, before opening it to resume.
  const [asking, setAsking] = useState(false);
  const [asked, setAsked] = useState(0);
  const askable = f.state === 'FAILED' || f.state === 'STOPPED';
  return (
    <li className="board-finished" data-testid="board-finished" data-task-id={f.taskId} data-state={f.state}>
      <span className="mono muted">#{f.seq}</span>
      <Link to={`/tasks/${f.taskId}`} className="board-finished-title" title={f.description}>
        {sessionTitle(f, 70)}
      </Link>
      <span className={`board-finished-status tone-${st.tone}`} data-testid="board-finished-status">
        {st.text}
      </span>
      {f.prUrl && /^https?:\/\//.test(f.prUrl) && (
        <a href={f.prUrl} target="_blank" rel="noreferrer" className="small" data-testid="board-finished-pr">
          PR ↗
        </a>
      )}
      {askable && (
        <button type="button" className="btn small" aria-expanded={asking} data-testid="board-finished-ask" onClick={() => setAsking((v) => !v)}>
          {asking ? 'Hide questions' : askButtonLabel(asked)}
        </button>
      )}
      {asking && (
        <div className="board-finished-askbox">
          <AskAgent taskId={f.taskId} kind="ended" onCount={setAsked} />
        </div>
      )}
    </li>
  );
}

function Finished({ list }: { list: BoardFinished[] }) {
  if (list.length === 0) return null;
  const rows = (
    <ul className="board-finished-list">
      {list.map((f) => (
        <FinishedRow key={f.taskId} f={f} />
      ))}
    </ul>
  );
  // A few rows are shown; many are folded away so finished work never pushes the running cards down the page.
  if (list.length <= FINISHED_FOLD_OVER) return rows;
  return (
    <details className="board-finished-fold" data-testid="board-finished-fold">
      <summary>{list.length} finished</summary>
      {rows}
    </details>
  );
}

export function SessionGroups({ groups, selectedId, onSelect }: { groups: BoardGroup[]; selectedId: string | null; onSelect: (taskId: string) => void }) {
  if (groups.length === 0)
    return (
      <p className="board-none muted small" data-testid="board-sessions-empty">
        No session is running, waiting or queued.
      </p>
    );
  return (
    <div className="board-groups" data-testid="board-sessions">
      {groups.map((g) => (
        <div key={g.key} className="board-group" data-testid="board-session-group" data-epic={g.epicTaskId ?? ''}>
          {g.title ? (
            <h3 className="board-group-title" data-testid="board-session-group-title">
              {g.title}
              <span className="board-group-summary muted small" data-testid="board-group-summary">
                {' '}
                · {g.summary}
              </span>
            </h3>
          ) : (
            g.finished.length > 0 && (
              <p className="board-group-summary muted small" data-testid="board-group-summary">
                {g.summary}
              </p>
            )
          )}
          {g.sessions.length > 0 && (
            <ul className="board-cards">
              {g.sessions.map((s) => (
                <SessionCard key={s.taskId} s={s} selected={s.taskId === selectedId} onSelect={onSelect} />
              ))}
            </ul>
          )}
          <Finished list={g.finished} />
        </div>
      ))}
    </div>
  );
}
