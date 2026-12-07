import { EpicApprovals, SplitApprovals } from './board/ApprovalControls';
import { AskAgent } from './board/AskAgent';
import { approvalsBody, endedEpic, initialPartApprovals, splitPartKeys, type Approvals, type PartApprovals } from './lib/approvals';
import { askCoordinatorLabel } from './lib/ask';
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
  epicSessionRows,
  turnText,
  type BoardCoordinator,
  type BoardProposal,
} from './lib/board';
import { coordinatorNow } from './lib/coordinator';
import { formatTokens, plural } from './lib/format';
import { sessionTitle } from './lib/sessions';

/* B-064b / B-086 / B-100: the coordinator card, in the left column of the Live board (one block per epic, stacked).
   Logic lives in lib/board.ts, lib/boardFlow.ts and lib/coordinator.ts. */

/** `approvals` (B-106): the epic's setting, what the sessions of a split ask to approve unless changed here; undefined = an older server. */
export function ProposalCard({ p, known, approvals, sessionFlow, onDecided }: { p: BoardProposal; known: { taskId: string; seq: number }[]; approvals?: Approvals; /** B-110: the flow chosen for the epic's sessions. */ sessionFlow?: string | null; onDecided: () => void }) {
  // B-106 (D-177): approvals of the sessions this split creates, chosen before it is approved.
  const partKeys = p.kind === 'split' && approvals ? splitPartKeys(p.payload) : [];
  // Until the user changes something here, the card follows the epic's setting (it can change while the card is open).
  const [edited, setParts] = useState<PartApprovals>();
  const parts = edited ?? (approvals ? initialPartApprovals(partKeys, approvals) : {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  // B-102 (D-174): questions to the coordinator about this proposal; no decision while it answers (the server refuses it).
  const [asking, setAsking] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [asked, setAsked] = useState(0);
  // B-102 (D-175): send the proposal back with a change; the coordinator proposes again in its next turn.
  const [revising, setRevising] = useState(false);
  const [change, setChange] = useState('');
  const [lastQuestion, setLastQuestion] = useState('');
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
  const lines = proposalSummary(p.kind, p.payload, known, sessionFlow);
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
      {approvals && partKeys.length > 0 && <SplitApprovals keys={partKeys} parts={parts} defaults={approvals} disabled={busy} onChange={setParts} />}
      <div className="board-event-actions">
        <button
          type="button"
          className="btn primary"
          data-testid="coordinator-approve"
          disabled={busy || answering}
          onClick={() => void run(() => api.approveProposal(p.id, approvals ? approvalsBody(parts, partKeys, approvals) : undefined))}
        >
          Approve
        </button>
        {!rejecting && (
          <button type="button" className="btn" data-testid="coordinator-reject" disabled={busy || answering} onClick={() => setRejecting(true)}>
            Reject
          </button>
        )}
        {!revising && (
          <button
            type="button"
            className="btn"
            data-testid="coordinator-revise"
            disabled={busy || answering}
            title="Reject this proposal and have the coordinator propose it again with your change"
            onClick={() => {
              setChange((c) => c || lastQuestion);
              setRevising(true);
            }}
          >
            Revise…
          </button>
        )}
        <button type="button" className="btn" aria-expanded={asking} data-testid="coordinator-ask" onClick={() => setAsking((v) => !v)}>
          {asking ? 'Hide questions' : askCoordinatorLabel(asked)}
        </button>
      </div>
      {revising && (
        <div className="stack proposal-revise" data-testid="coordinator-revise-form">
          <textarea
            rows={2}
            data-testid="coordinator-revise-text"
            value={change}
            onChange={(e) => setChange(e.target.value)}
            placeholder="What should the coordinator change? For example: split the UI into two sessions."
            maxLength={2000}
            aria-label="What the coordinator should change"
            disabled={busy}
          />
          <div className="board-event-actions">
            <button type="button" className="btn primary" data-testid="coordinator-revise-confirm" disabled={busy || answering || !change.trim()} onClick={() => void run(() => api.reviseProposal(p.id, change.trim()))}>
              Ask for a new proposal
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setRevising(false)}>
              Cancel
            </button>
            <span className="muted small">This proposal is rejected; the coordinator uses one turn to propose again.</span>
          </div>
        </div>
      )}
      {asking && <AskAgent taskId={String(p.id)} proposalId={p.id} kind="proposal" onBusy={setAnswering} onCount={setAsked} onLast={setLastQuestion} />}
      {rejecting && (
        <div className="board-event-actions">
          <input type="text" data-testid="coordinator-reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional, the coordinator sees it)" maxLength={2000} aria-label="Reason for rejecting" disabled={busy} />
          <button type="button" className="btn" data-testid="coordinator-reject-confirm" disabled={busy || answering} onClick={() => void run(() => api.rejectProposal(p.id, rejectBody(reason)))}>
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

/** B-106: the epic's own approval setting as the default of a split; undefined from an older server (or no board entry). */
export function epicApprovals(c: Pick<BoardCoordinator, 'approvePlan' | 'approvePR'> | undefined): Approvals | undefined {
  return c && c.approvePlan !== undefined && c.approvePR !== undefined ? { plan: c.approvePlan, pr: c.approvePR } : undefined;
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
  const counts = childCounts(c.children);
  const rows = epicSessionRows(c);
  const needsYou = c.openProposals.length;
  return (
    <li className="coord-card" data-testid="coordinator" data-task-id={c.taskId} data-seq={c.seq}>
      <div className="coord-head">
        <Link to={`/tasks/${c.taskId}`} className="coord-title" data-testid="coordinator-link">
          <span className="coord-kicker">#{c.seq} coordinator</span>
          <span>{sessionTitle(c, 80)}</span>
        </Link>
        <span className="coord-badges">
          <span className="badge tone-idle" data-testid="coordinator-turn">
            {turnText(c)}
          </span>
          <span className={`badge ${needsYou > 0 ? 'tone-wait' : 'tone-idle'}`} data-testid="coordinator-status">
            {coordinatorStatus(c)}
          </span>
        </span>
      </div>

      <div className="coord-body">
          <div className="coord-section" data-testid="coordinator-split">
            <span className="coord-heading">◇ Split &amp; order</span>
            {rows.length === 0 ? (
              <span className="muted small" data-testid="coordinator-no-children">
                No session yet.
              </span>
            ) : (
              <ol className="coord-rows small" data-testid="coordinator-children">
                {rows.map((r) => (
                  <li key={r.key} className="coord-row" data-testid="coordinator-child" data-task-id={r.taskId ?? ''} data-state={r.state}>
                    <span className="coord-row-main">
                      {r.taskId && r.seq !== null ? (
                        <Link to={`/tasks/${r.taskId}`} className="mono">
                          #{r.seq}
                        </Link>
                      ) : null}
                      {r.name && <span className="mono coord-row-name">{r.name}</span>}
                      <span className={`coord-row-status tone-${r.tone}`} data-testid="coordinator-child-status">
                        {r.status}
                      </span>
                    </span>
                    {r.dep && (
                      <span className="coord-row-dep mono muted" data-testid="coordinator-child-dep">
                        {r.dep}
                      </span>
                    )}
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
            <dt>PRs created</dt>
            <dd data-testid="coordinator-children-done">
              {counts.done} / {counts.total}
            </dd>
            <dt>running</dt>
            <dd data-testid="coordinator-children-running">{plural(counts.running, 'session')}</dd>
            {counts.waiting + counts.ended > 0 && (
              <>
                <dt>other</dt>
                <dd>{[counts.waiting > 0 ? `${counts.waiting} waiting to start` : '', counts.ended > 0 ? `${counts.ended} ended without PR` : ''].filter(Boolean).join(', ')}</dd>
              </>
            )}
            {c.tokensUsed !== undefined && (
              <>
                <dt>tokens</dt>
                <dd data-testid="coordinator-tokens">{formatTokens(c.tokensUsed)}</dd>
              </>
            )}
          </dl>

          {needsYou > 0 && (
            <div className="coord-section coord-needs" data-testid="coordinator-needs-you">
              {/* B-104: the proposals are decided in the "Needs you" queue at the top of the board, not here as well. */}
              <span className="coord-heading coord-heading-wait">
                ◇ {plural(needsYou, 'proposal')} {needsYou === 1 ? 'waits' : 'wait'} in Needs you ↑
              </span>
            </div>
          )}

          <EpicApprovals c={c} onChanged={onDecided} />

          <EpicSignoff c={c} onDone={onDecided} />
      </div>
    </li>
  );
}

export function CoordinatorStrip({ coordinators, onDecided }: { coordinators: BoardCoordinator[]; onDecided: () => void }) {
  if (coordinators.length === 0) return null;
  return (
    <aside className="board-coord-col" aria-label="Coordinators" data-testid="coordinator-strip">
      <ul className="coord-cards">
        {coordinators.map((c) => (
          <CoordinatorBlock key={c.taskId} c={c} onDecided={onDecided} />
        ))}
      </ul>
    </aside>
  );
}

/**
 * B-083: the proposals of one coordinator on its session page, with the same Approve/Reject as the board (D-155).
 * `c` is the coordinator's board entry; undefined once it ended (the board lists active coordinators only).
 */
export function CoordinatorSessionPanel({
  c,
  task,
  sessions,
  onDecided,
}: {
  c: BoardCoordinator | undefined;
  /** B-107: the coordinator's own task, for the approvals control after it ended. */
  task?: { id: string; approvePlan?: boolean; approvePR?: boolean };
  sessions: { id: string; seq: number; state: string; approvePlan?: boolean; approvePR?: boolean }[];
  onDecided: () => void;
}) {
  // B-107: an ended coordinator is off the board, but its sessions may still run: the epic control stays for them.
  const epic = c ?? (task ? endedEpic(task, sessions) : undefined);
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
            <ProposalCard key={p.id} p={p} known={known} approvals={epicApprovals(c)} sessionFlow={c?.sessionFlow} onDecided={onDecided} />
          ))}
        </ul>
      ) : (
        <p className="muted small" data-testid="coordinator-no-proposals">
          {c ? 'No open proposal.' : 'No open proposal: the coordinator has ended.'}
        </p>
      )}
      {epic && <EpicApprovals c={epic} onChanged={onDecided} />}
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
