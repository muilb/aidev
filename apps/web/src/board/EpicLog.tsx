import { useLayoutEffect, useRef } from 'react';
import { Empty } from '../components';
import { logLine, type BoardCoordinator, type BoardLogEntry, type BoardSession } from '../lib/board';
import { groupLog, isAtBottom, logActor, logTime, type LogGroup } from '../lib/boardLayout';
import { formatDateTime } from '../lib/format';

/* B-090: the harness log grouped by epic (coordinator and its children) and "Other", tail -f style. */

function LogBox({ g }: { g: LogGroup }) {
  const box = useRef<HTMLOListElement>(null);
  // Follow the bottom until the reader scrolls up; scrolling back down resumes following.
  const follow = useRef(true);
  const last = g.entries[g.entries.length - 1]?.id;
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [last]);
  return (
    <section className="epic-log-group" data-testid="board-log-group" data-epic={g.epicTaskId ?? ''} aria-label={g.title}>
      <div className="epic-log-head small">
        <span>{g.title}</span>
        <span className="muted mono">tail -f · {g.entries.length}</span>
      </div>
      <ol
        ref={box}
        className="board-log epic-log mono"
        data-testid="board-log"
        tabIndex={0}
        onScroll={(e) => {
          follow.current = isAtBottom(e.currentTarget);
        }}
      >
        {g.entries.map((l, i) => {
          const who = logActor(l);
          const newest = i === g.entries.length - 1;
          return (
            <li key={l.id} className={newest ? 'is-newest' : undefined} data-testid="board-log-entry" data-type={l.type} data-epic={l.epicTaskId ?? ''}>
              <span className="epic-log-mark" aria-hidden="true">
                {newest ? '›' : ''}
              </span>
              <time className="muted" dateTime={l.ts} title={formatDateTime(l.ts)}>
                {logTime(l.ts)}
              </time>
              <span className="epic-log-seq">{l.seq ? `#${l.seq}` : ''}</span>
              <span className={`epic-log-who agent-${who.tone}`}>{who.label}</span>
              <span className="epic-log-msg" title={logLine({ ...l, seq: null })}>
                {logLine({ ...l, seq: null })}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function EpicLog({ entries, coordinators, sessions }: { entries: BoardLogEntry[]; coordinators: BoardCoordinator[]; sessions: BoardSession[] }) {
  if (entries.length === 0) return <Empty>Nothing logged yet.</Empty>;
  const groups = groupLog(entries, coordinators, sessions);
  return (
    <div className="epic-logs" data-testid="board-log-groups">
      {groups.map((g) => (
        <LogBox key={g.key} g={g} />
      ))}
    </div>
  );
}
