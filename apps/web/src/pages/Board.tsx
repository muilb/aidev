import { useEffect, useState } from 'react';
import { ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import { lockText } from '../lib/board';
import { orderedSessions, resolveSelectedId } from '../lib/boardFlow';
import { boardEpics, groupSessionsByEpic } from '../lib/boardLayout';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { BoardHeader } from '../board/BoardHeader';
import { EpicLog } from '../board/EpicLog';
import { FlowDiagram } from '../board/FlowDiagram';
import { SessionSwimlane } from '../board/SessionSwimlane';
import type { BoardPanelsData } from '../lib/boardPanels';

const POLL_MS = 5000;

/* B-100 (D-167): coordinator column on the left (sticky), the flow diagram on the right, the selected session's swimlane
   full width below, then Gate locks and the Epic log. Narrow screens stack everything. */
export function BoardPage() {
  const board = useLoad(() => api.board());
  const { reload } = board;
  useBoardEvents(reload);
  // Gate locks have no SSE event (D-138): poll lightly.
  useEffect(() => {
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [reload]);
  // The card the user clicked; falls back to the default (needs you, else running, else first) once it leaves the board.
  const [picked, setPicked] = useState<string | null>(null);
  const b = board.data;
  const coordinators = b?.coordinators ?? [];
  const groups = b ? groupSessionsByEpic(b.sessions, coordinators) : [];
  const ordered = orderedSessions(groups);
  const selectedId = resolveSelectedId(ordered, picked);
  const selected = ordered.find((s) => s.taskId === selectedId);
  // Forget a pick once its session left the board, so it does not take over again if that session comes back.
  const pickedGone = picked !== null && b !== undefined && !ordered.some((s) => s.taskId === picked);
  useEffect(() => {
    if (pickedGone) setPicked(null);
  }, [pickedGone]);
  return (
    <Page title="Live board">
      <ErrorNote error={board.error} />
      {!b && board.loading && <p className="muted">Loading…</p>}
      {b && (
        <div className="board-page">
          <BoardHeader b={b} />
          <div className={`board-layout${coordinators.length > 0 ? ' has-coord' : ''}`}>
            <CoordinatorStrip coordinators={coordinators} onDecided={reload} />
            <FlowDiagram b={b as typeof b & BoardPanelsData} epics={boardEpics(b)} groups={groups} selectedId={selectedId} onSelect={setPicked} onDecided={reload} />
          </div>
          {/* keyed: a new selection mounts the block again, with its short fade-in (B-101) */}
          {selected && <SessionSwimlane key={selected.taskId} s={selected} events={b.events} />}
          <h2 className="section-title">Gate locks</h2>
          {b.locks.length === 0 ? (
            <p className="board-none muted small" data-testid="board-locks-empty">
              No gate lock is held or awaited.
            </p>
          ) : (
            <table className="table" data-testid="board-locks">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Lock</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {b.locks.map((l) => (
                  <tr key={`${l.projectId}/${l.name}`} data-testid="board-lock" data-held={String(l.held)}>
                    <td className="mono small">{l.projectId}</td>
                    <td className="mono small">{l.name}</td>
                    <td>{lockText(l)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h2 className="section-title">Epic log</h2>
          <EpicLog entries={b.harnessLog} coordinators={coordinators} sessions={b.sessions} />
        </div>
      )}
    </Page>
  );
}
