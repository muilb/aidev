import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import {
  decideBody,
  describeDecideError,
  eventButtons,
  eventTitle,
  firstOptions,
  lockText,
  overlapFiles,
  handoffFindings,
  handoffDirection,
  sourceLabel,
  taskRef,
  type BoardEvent,
  type BoardSession,
  type DecideAction,
  type DecideFailure,
} from '../lib/board';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { BoardHeader } from '../board/BoardHeader';
import { EpicLog } from '../board/EpicLog';
import { SessionGroups } from '../board/SessionGroups';

const POLL_MS = 5000;

function EventCard({ e, sessions, onDecided }: { e: BoardEvent; sessions: BoardSession[]; onDecided: () => void }) {
  const [first, setFirst] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DecideFailure>();
  const files = overlapFiles(e.payload);
  const findings = handoffFindings(e.payload);
  const direction = handoffDirection(e.payload, sessions);
  const decide = async (action: DecideAction) => {
    setBusy(true);
    setFailure(undefined);
    try {
      await api.decideCrossEvent(e.id, decideBody(action, first));
      onDecided();
    } catch (err) {
      setFailure(describeDecideError(err, e.taskIds, first));
    } finally {
      setBusy(false);
    }
  };
  const buttons = eventButtons(e);
  return (
    <li className="board-event" data-testid="board-event" data-event-id={e.id} data-kind={e.kind}>
      <div className="board-event-head">
        <span className="chip" data-testid="board-event-source">
          {sourceLabel(e.source)}
        </span>
        <strong>{eventTitle(e)}</strong>
        <span className="muted small">{direction ?? e.taskIds.map((id) => taskRef(id, sessions)).join(' + ')}</span>
      </div>
      {findings.length > 0 && (
        <ul className="board-event-findings small" data-testid="board-event-findings">
          {findings.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="board-event-files mono small" data-testid="board-event-files">
          {files.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      <div className="board-event-actions">
        {buttons.some((b) => b.choosesFirst) && (
          <select value={first} onChange={(ev) => setFirst(ev.target.value)} aria-label="Who goes first" data-testid="board-event-first" disabled={busy}>
            {firstOptions(e.taskIds, sessions).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        {buttons.map((b) => (
          <button key={b.action} type="button" className="btn" data-testid={`board-event-${b.action}`} disabled={busy} onClick={() => void decide(b.action)}>
            {b.label}
          </button>
        ))}
      </div>
      {failure && (
        <div className="alert alert-wait" role="alert" data-testid="board-event-error">
          {failure.message}{' '}
          {failure.forkTaskId && (
            <Link to={`/tasks/${failure.forkTaskId}`} data-testid="board-event-fork-link">
              Open {taskRef(failure.forkTaskId, sessions)} to fork it
            </Link>
          )}
        </div>
      )}
    </li>
  );
}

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
            <section aria-label="Cross-session events">
              <h2 className="section-title">Cross-session events</h2>
              {b.events.length === 0 ? (
                <Empty>No open events.</Empty>
              ) : (
                <ul className="board-events" data-testid="board-events">
                  {b.events.map((e) => (
                    <EventCard key={e.id} e={e} sessions={b.sessions} onDecided={reload} />
                  ))}
                </ul>
              )}
            </section>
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
