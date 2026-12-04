import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import {
  decideBody,
  describeDecideError,
  eventButtons,
  eventTitle,
  firstOptions,
  handoffDirection,
  handoffFindings,
  overlapFiles,
  sourceLabel,
  taskRef,
  type BoardCoordinator,
  type BoardEvent,
  type BoardLock,
  type BoardSession,
  type DecideAction,
  type DecideFailure,
} from '../lib/board';
import { autoRulesText, eventsLine, pendingCount, proposalCount, proposalsLine } from '../lib/boardPanels';

export function EventCard({ e, sessions, onDecided }: { e: BoardEvent; sessions: Pick<BoardSession, 'taskId' | 'seq'>[]; onDecided: () => void }) {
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

/** B-087: the right-hand Decision inbox: pending count, the open cross events count (HARNESS DETECTED), the coordinator proposals count (COORDINATOR) and the auto-rules line (HARNESS RULE). B-104: counts only; the decisions are taken in board/NeedsQueue.tsx. */
export function DecisionInbox({ events, coordinators, locks }: { events: BoardEvent[]; coordinators: BoardCoordinator[]; locks: BoardLock[] }) {
  const proposals = proposalCount(coordinators);
  const pending = pendingCount(events, coordinators);
  return (
    <section aria-label="Decision inbox" className="flow-box box-you" data-testid="decision-inbox">
      <h2 className="section-title">
        Decision inbox <span className="chip" data-testid="inbox-pending">pending {pending}</span>
      </h2>
      <p className="flow-box-sub muted small">you approve cross-session moves</p>
      {events.length === 0 ? (
        <p className="muted small" data-testid="inbox-empty">
          No harness event needs a decision.
        </p>
      ) : (
        // B-104: the events are decided in the "Needs you" queue at the top of the board.
        <p className="inbox-line" data-testid="inbox-events">
          <span className="chip">{sourceLabel('harness_detected')}</span> {eventsLine(events.length)}
        </p>
      )}
      {proposals > 0 && (
        <p className="inbox-line" data-testid="inbox-proposals">
          <span className="chip">{sourceLabel('coordinator')}</span> {proposalsLine(proposals)}
        </p>
      )}
      <p className="inbox-line muted small" data-testid="inbox-auto-rules">
        <span className="chip">{sourceLabel('harness_rule')}</span> auto-rules: {autoRulesText(locks)}
      </p>
    </section>
  );
}
