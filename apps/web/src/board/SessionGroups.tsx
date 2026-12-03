import { Empty } from '../components';
import type { BoardCoordinator, BoardEvent, BoardSession } from '../lib/board';
import { groupSessionsByEpic } from '../lib/boardLayout';
import { SessionCard } from './SessionCard';

/* B-085: dispatch cards grouped under their epic ("Epic #n: …"), then "Other sessions"; no headings without an epic. */
export function SessionGroups({ sessions, coordinators, events }: { sessions: BoardSession[]; coordinators: BoardCoordinator[]; events: BoardEvent[] }) {
  if (sessions.length === 0) return <Empty>No session is running, waiting or queued.</Empty>;
  const groups = groupSessionsByEpic(sessions, coordinators);
  return (
    <div className="board-groups" data-testid="board-sessions">
      {groups.map((g) => (
        <div key={g.key} className="board-group" data-testid="board-session-group" data-epic={g.epicTaskId ?? ''}>
          {g.title && (
            <h3 className="board-group-title" data-testid="board-session-group-title">
              {g.title}
              <span className="muted small"> · {g.sessions.length} on the board</span>
            </h3>
          )}
          <ul className="board-rows">
            {g.sessions.map((s) => (
              <SessionCard key={s.taskId} s={s} events={events} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
