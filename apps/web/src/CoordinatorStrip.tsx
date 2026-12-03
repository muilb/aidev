import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from './lib/api';
import {
  childCounts,
  childDepLabel,
  coordinatorStatus,
  describeProposalError,
  describeSignoffError,
  proposalSummary,
  proposalTitle,
  rejectBody,
  signoffConfirmText,
  signoffStage,
  splitLines,
  turnText,
  type BoardCoordinator,
  type BoardProposal,
} from './lib/board';
import { coordinatorNow } from './lib/coordinator';
import { formatTokens, plural } from './lib/format';
import { sessionTitle } from './lib/sessions';

/* B-064b / B-086: the coordinator card at the top of the Live board. Logic lives in lib/board.ts and lib/coordinator.ts. */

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

/** B-086 (D-162): Epic sign-off with an inline confirmation; children are not stopped. */
function EpicSignoff({ c, onDone }: { c: BoardCoordinator; onDone: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [signedOff, setSignedOff] = useState(false);
  const [error, setError] = useState<string>();
  const stage = signoffStage({ confirming, signedOff });
  const signOff = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.signoffCoordinator(c.taskId);
      setConfirming(false);
      setSignedOff(true);
    } catch (err) {
      setError(describeSignoffError(err));
    } finally {
      setBusy(false);
      onDone();
    }
  };
  return (
    <div className="coord-section coord-signoff" data-testid="coordinator-signoff">
      <span className="coord-heading">◇ Epic sign-off</span>
      <span className="muted small">Ends the coordinator and rejects its open proposals. Child sessions keep running; their PRs need no sign-off.</span>
      {stage === 'done' ? (
        <span className="small" role="status" data-testid="coordinator-signoff-done">
          Signed off — the coordinator is ending.
        </span>
      ) : stage === 'button' ? (
        <button type="button" className="btn" data-testid="coordinator-signoff-button" disabled={busy} onClick={() => setConfirming(true)}>
          Epic sign-off
        </button>
      ) : (
        <div className="coord-confirm" role="alertdialog" aria-label="Confirm epic sign-off" data-testid="coordinator-signoff-confirm">
          <p className="small">{signoffConfirmText(c)}</p>
          <div className="btn-row">
            <button type="button" className="btn primary" data-testid="coordinator-signoff-yes" disabled={busy} onClick={() => void signOff()}>
              Sign off
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="alert alert-wait" role="alert" data-testid="coordinator-signoff-error">
          {error}
        </div>
      )}
    </div>
  );
}

function CoordinatorBlock({ c, onDecided }: { c: BoardCoordinator; onDecided: () => void }) {
  const known = c.children.flatMap((k) => [{ taskId: k.taskId, seq: k.seq }, ...k.waitingOn.map((w) => ({ taskId: w.taskId, seq: w.seq }))]);
  known.push({ taskId: c.taskId, seq: c.seq });
  const counts = childCounts(c.children);
  const split = splitLines(c.split ?? []);
  const needsYou = c.openProposals.length;
  return (
    <li className="coord-card" data-testid="coordinator" data-task-id={c.taskId} data-seq={c.seq}>
      <div className="coord-head">
        <Link to={`/tasks/${c.taskId}`} className="coord-title" data-testid="coordinator-link">
          <span className="coord-kicker">#{c.seq} coordinator</span>
          <span>{sessionTitle(c, 80)}</span>
        </Link>
        <span className="badge tone-idle" data-testid="coordinator-turn">
          {turnText(c)}
        </span>
        <span className={`badge ${needsYou > 0 ? 'tone-wait' : 'tone-idle'}`} data-testid="coordinator-status">
          {coordinatorStatus(c)}
        </span>
      </div>

      <div className="coord-body">
        <div className="coord-col">
          <div className="coord-section" data-testid="coordinator-split">
            <span className="coord-heading">◇ Split &amp; order</span>
            {split.length === 0 ? (
              <span className="muted small">No split approved yet.</span>
            ) : (
              <ol className="coord-split mono small">
                {split.map((l, i) => (
                  <li key={i} data-testid="coordinator-split-part">
                    {l}
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="coord-section">
            <span className="coord-label">now</span>
            <span className="coord-now mono small" data-testid="coordinator-now">
              › {coordinatorNow(c)}
            </span>
          </div>

          <dl className="coord-stats small" data-testid="coordinator-stats">
            <dt>children</dt>
            <dd data-testid="coordinator-children-done">
              {counts.done} / {counts.total} done
            </dd>
            <dt>running</dt>
            <dd data-testid="coordinator-children-running">{plural(counts.running, 'session')}</dd>
            {counts.waiting + counts.ended > 0 && (
              <>
                <dt>other</dt>
                <dd>{[counts.waiting > 0 ? `${counts.waiting} not started` : '', counts.ended > 0 ? `${counts.ended} ended without PR` : ''].filter(Boolean).join(', ')}</dd>
              </>
            )}
            {c.tokensUsed !== undefined && (
              <>
                <dt>tokens</dt>
                <dd data-testid="coordinator-tokens">{formatTokens(c.tokensUsed)}</dd>
              </>
            )}
          </dl>

          {c.children.length === 0 ? (
            <p className="muted small" data-testid="coordinator-no-children">
              No session yet.
            </p>
          ) : (
            <ul className="coord-children small" data-testid="coordinator-children">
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
        </div>
        <div className="coord-col">
          {needsYou > 0 && (
            <div className="coord-section coord-needs" data-testid="coordinator-needs-you">
              <span className="coord-heading coord-heading-wait">◇ Needs you · {needsYou}</span>
              <ul className="coord-proposals" data-testid="coordinator-proposals">
                {c.openProposals.map((p) => (
                  <ProposalCard key={p.id} p={p} known={known} onDecided={onDecided} />
                ))}
              </ul>
            </div>
          )}

          <EpicSignoff c={c} onDone={onDecided} />
        </div>
      </div>
    </li>
  );
}

export function CoordinatorStrip({ coordinators, onDecided }: { coordinators: BoardCoordinator[]; onDecided: () => void }) {
  if (coordinators.length === 0) return null;
  return (
    <section aria-label="Coordinators" data-testid="coordinator-strip">
      <h2 className="section-title">Coordinators</h2>
      <ul className="coord-cards">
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
