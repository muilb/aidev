import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from './lib/api';
import { childDepLabel, coordinatorStatus, describeProposalError, proposalSummary, proposalTitle, rejectBody, turnText, type BoardCoordinator, type BoardProposal } from './lib/board';
import { sessionTitle } from './lib/sessions';

/* B-064b: the coordinator strip at the top of the Live board. Logic lives in lib/board.ts. */

function ProposalCard({ p, known, onDecided }: { p: BoardProposal; known: { taskId: string; seq: number }[]; onDecided: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      onDecided();
    } catch (err) {
      setError(describeProposalError(err));
      // A stale proposal (already decided, gone) leaves the board out of date: refresh it too.
      onDecided();
    } finally {
      setBusy(false);
    }
  };
  const lines = proposalSummary(p.kind, p.payload, known);
  return (
    <li className="board-event" data-testid="coordinator-proposal" data-proposal-id={p.id} data-kind={p.kind}>
      <div className="board-event-head">
        <span className="chip" data-testid="coordinator-proposal-kind">
          {p.kind}
        </span>
        <strong>{proposalTitle(p.kind)}</strong>
      </div>
      {lines.length > 0 && (
        <ul className="board-event-findings small" data-testid="coordinator-proposal-summary">
          {lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      {p.rationale && (
        <p className="muted small" data-testid="coordinator-proposal-rationale">
          Why: {p.rationale}
        </p>
      )}
      <div className="board-event-actions">
        <button type="button" className="btn primary" data-testid="coordinator-approve" disabled={busy} onClick={() => void run(() => api.approveProposal(p.id))}>
          Approve
        </button>
        {!rejecting && (
          <button type="button" className="btn" data-testid="coordinator-reject" disabled={busy} onClick={() => setRejecting(true)}>
            Reject
          </button>
        )}
      </div>
      {rejecting && (
        <div className="board-event-actions">
          <input type="text" data-testid="coordinator-reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional, the coordinator sees it)" maxLength={2000} aria-label="Reason for rejecting" disabled={busy} />
          <button type="button" className="btn" data-testid="coordinator-reject-confirm" disabled={busy} onClick={() => void run(() => api.rejectProposal(p.id, rejectBody(reason)))}>
            Confirm reject
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setRejecting(false)}>
            Cancel
          </button>
        </div>
      )}
      {error && (
        <div className="alert alert-wait" role="alert" data-testid="coordinator-proposal-error">
          {error}
        </div>
      )}
    </li>
  );
}

function CoordinatorBlock({ c, onDecided }: { c: BoardCoordinator; onDecided: () => void }) {
  const known = c.children.flatMap((k) => [{ taskId: k.taskId, seq: k.seq }, ...k.waitingOn.map((w) => ({ taskId: w.taskId, seq: w.seq }))]);
  known.push({ taskId: c.taskId, seq: c.seq });
  return (
    <li className="board-row" data-testid="coordinator" data-task-id={c.taskId} data-seq={c.seq}>
      <div className="board-row-head">
        <Link to={`/tasks/${c.taskId}`} className="board-row-title" data-testid="coordinator-link">
          <strong>#{c.seq}</strong> {sessionTitle(c, 60)}
        </Link>
        <span className="badge tone-idle" data-testid="coordinator-turn">
          {turnText(c)}
        </span>
        <span className="badge tone-wait" data-testid="coordinator-status">
          {coordinatorStatus(c)}
        </span>
      </div>
      {c.children.length === 0 ? (
        <p className="muted small" data-testid="coordinator-no-children">
          No session yet.
        </p>
      ) : (
        <ul className="board-event-files small" data-testid="coordinator-children">
          {c.children.map((k) => {
            const dep = childDepLabel(k);
            return (
              <li key={k.taskId} data-testid="coordinator-child" data-task-id={k.taskId} data-state={k.state}>
                <Link to={`/tasks/${k.taskId}`}>#{k.seq}</Link> <span className="muted">{k.state.toLowerCase().replace(/_/g, ' ')}</span>
                {dep && (
                  <span className="badge tone-wait" data-testid="coordinator-child-dep">
                    {dep}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {c.openProposals.length > 0 && (
        <ul className="board-events" data-testid="coordinator-proposals">
          {c.openProposals.map((p) => (
            <ProposalCard key={p.id} p={p} known={known} onDecided={onDecided} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function CoordinatorStrip({ coordinators, onDecided }: { coordinators: BoardCoordinator[]; onDecided: () => void }) {
  if (coordinators.length === 0) return null;
  return (
    <section aria-label="Coordinators" data-testid="coordinator-strip">
      <h2 className="section-title">Coordinators</h2>
      <ul className="board-rows">
        {coordinators.map((c) => (
          <CoordinatorBlock key={c.taskId} c={c} onDecided={onDecided} />
        ))}
      </ul>
    </section>
  );
}

/**
 * B-083: the proposals of one coordinator on its session page, with the same Approve/Reject as the board (D-155).
 * `c` is the coordinator's board entry; undefined once it ended (the board lists active coordinators only).
 */
export function CoordinatorSessionPanel({ c, sessions, onDecided }: { c: BoardCoordinator | undefined; sessions: { id: string; seq: number; state: string }[]; onDecided: () => void }) {
  const known = [...sessions.map((k) => ({ taskId: k.id, seq: k.seq })), ...(c ? c.children.flatMap((k) => k.waitingOn.map((w) => ({ taskId: w.taskId, seq: w.seq }))) : [])];
  if (c) known.push({ taskId: c.taskId, seq: c.seq });
  const open = c?.openProposals ?? [];
  return (
    <div className="card" data-testid="coordinator-panel">
      <h2>Proposals</h2>
      <p className="muted small">
        A coordinator has no plan to approve: each proposal is approved or rejected on its own, here or on the <Link to="/board" data-testid="coordinator-board-link">Live board</Link>.
      </p>
      {open.length > 0 ? (
        <ul className="board-events" data-testid="coordinator-proposals">
          {open.map((p) => (
            <ProposalCard key={p.id} p={p} known={known} onDecided={onDecided} />
          ))}
        </ul>
      ) : (
        <p className="muted small" data-testid="coordinator-no-proposals">
          {c ? 'No open proposal.' : 'No open proposal: the coordinator has ended.'}
        </p>
      )}
      <h3 className="small" style={{ marginTop: 12 }}>
        Sessions
      </h3>
      {sessions.length === 0 ? (
        <p className="muted small" data-testid="coordinator-no-children">
          No session yet.
        </p>
      ) : (
        <ul className="board-event-files small" data-testid="coordinator-children">
          {sessions.map((k) => {
            const dep = childDepLabel(c?.children.find((x) => x.taskId === k.id) ?? { waitingOn: [] });
            return (
              <li key={k.id} data-testid="coordinator-child" data-task-id={k.id} data-state={k.state}>
                <Link to={`/tasks/${k.id}`}>#{k.seq}</Link> <span className="muted">{k.state.toLowerCase().replace(/_/g, ' ')}</span>
                {dep && (
                  <span className="badge tone-wait" data-testid="coordinator-child-dep">
                    {dep}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
