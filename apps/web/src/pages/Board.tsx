import { useEffect } from 'react';
import { Empty, ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import { lockText } from '../lib/board';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { BoardHeader } from '../board/BoardHeader';
import { EpicLog } from '../board/EpicLog';
import { SessionGroups } from '../board/SessionGroups';
import { DecisionInbox } from '../board/DecisionInbox';
import { HandoffOutbox } from '../board/HandoffOutbox';
import { JevPanel } from '../board/JevPanel';
import { OrchestratorPanel } from '../board/OrchestratorPanel';
import type { BoardPanelsData } from '../lib/boardPanels';

const POLL_MS = 5000;

export function BoardPage() {
  const board = useLoad(() => api.board());
  const { reload } = board;
  useBoardEvents(reload);
  // Gate locks have no SSE event (D-138): poll lightly.
  useEffect(() => {
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [reload]);
  const b = board.data;
  const panels = (b ?? {}) as BoardPanelsData;
  return (
    <Page title="Live board">
      <ErrorNote error={board.error} />
      {!b && board.loading && <p className="muted">Loading…</p>}
      {b && (
        <>
          <BoardHeader b={b} />
          <CoordinatorStrip coordinators={b.coordinators ?? []} onDecided={reload} />
          <div className="board-grid">
            <section aria-label="Sessions">
              <h2 className="section-title">Dispatch to sessions</h2>
              <SessionGroups sessions={b.sessions} coordinators={b.coordinators ?? []} events={b.events} />
            </section>
            <div className="board-side">
              <DecisionInbox events={b.events} sessions={b.sessions} coordinators={b.coordinators ?? []} locks={b.locks} onDecided={reload} />
              <OrchestratorPanel stats={panels.stats} />
              <JevPanel stats={panels.stats} />
              <HandoffOutbox handoffs={panels.handoffs ?? []} />
            </div>
          </div>
          <h2 className="section-title">Gate locks</h2>
          {b.locks.length === 0 ? (
            <Empty>No gate lock is held or awaited.</Empty>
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
          <EpicLog entries={b.harnessLog} coordinators={b.coordinators ?? []} sessions={b.sessions} />
        </>
      )}
    </Page>
  );
}
