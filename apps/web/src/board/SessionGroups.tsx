import type { BoardSession } from '../lib/board';
import type { SessionGroup } from '../lib/boardLayout';
import { SessionCard } from './SessionCard';

/* B-085 / B-100: compact dispatch cards laid out side by side (wrapping), grouped under their epic ("Epic #n: …"), then
   "Other sessions"; no headings without an epic. `groups` from groupSessionsByEpic. */
export function SessionGroups({ groups, selectedId, onSelect }: { groups: SessionGroup<BoardSession>[]; selectedId: string | null; onSelect: (taskId: string) => void }) {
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
          {g.title && (
            <h3 className="board-group-title" data-testid="board-session-group-title">
              {g.title}
              <span className="muted small"> · {g.sessions.length} on the board</span>
            </h3>
          )}
          <ul className="board-cards">
            {g.sessions.map((s) => (
              <SessionCard key={s.taskId} s={s} selected={s.taskId === selectedId} onSelect={onSelect} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
