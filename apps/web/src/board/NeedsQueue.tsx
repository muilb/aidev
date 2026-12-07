import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ProposalCard, epicApprovals } from '../CoordinatorStrip';
import { ErrorNote } from '../components';
import { Markdown } from '../Markdown';
import { api } from '../lib/api';
import type { BoardData } from '../lib/board';
import { coordinatorKnown } from '../lib/boardFlow';
import { approveLabel, NEEDS_VISIBLE, needsItems, type NeedsItem } from '../lib/boardNeeds';
import { askButtonLabel } from '../lib/ask';
import { AskAgent } from './AskAgent';
import { EventCard } from './DecisionInbox';

/* B-104 (D-170): the "Needs you" queue at the top of the Live board. Everything that waits for a decision is here and
   only here: plan / PR approvals (approve, look at the plan, reject with a comment, without opening the session),
   coordinator proposals and harness events (overlap, handoff). The coordinator card and the Decision inbox keep a count.
   A look ("View plan") never decides; only Approve and Confirm reject do. B-102: "Ask the agent" opens a question box; the
   agent answers without changing anything, and the decision buttons wait while it answers. */

function ApprovalItem({ it, onSelect, onDecided }: { it: Extract<NeedsItem, { kind: 'plan' | 'pr' }>; onSelect: (taskId: string) => void; onDecided: () => void }) {
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [asking, setAsking] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [asked, setAsked] = useState(0);
  // B-102 (D-176), PR only: send the change back to the agent instead of approving or rejecting it.
  const [changing, setChanging] = useState(false);
  const [change, setChange] = useState('');
  // The latest question: what "Revise plan…" / "Request changes…" start from (it is often the change the user wants).
  const [lastQuestion, setLastQuestion] = useState('');
  const isPlan = it.kind === 'plan';
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      // Also after an error: a stale item (already decided elsewhere) must leave the queue.
      onDecided();
    }
  };
  return (
    <li className="needsq-item" data-testid="needsq-item" data-kind={it.kind} data-task-id={it.taskId}>
      <div className="needsq-head">
        <span className="chip needsq-kind">{isPlan ? 'plan' : 'PR'}</span>
        <button type="button" className="needsq-title" onClick={() => onSelect(it.taskId)} title="Show this session's swimlane" data-testid="needsq-select">
          <span className="mono muted">#{it.seq}</span> {it.title}
        </button>
      </div>
      <div className="needsq-actions">
        <button type="button" className="btn primary small" disabled={busy || answering} data-testid="needsq-approve" onClick={() => void run(() => (isPlan ? api.approvePlan(it.taskId) : api.approvePR(it.taskId)))}>
          {approveLabel(it.kind)}
        </button>
        {isPlan ? (
          <button type="button" className="btn small" aria-expanded={open} data-testid="needsq-view" onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide plan' : 'View plan'}
          </button>
        ) : (
          <Link className="btn small" to={`/tasks/${it.taskId}`} data-testid="needsq-open">
            Open the diff ›
          </Link>
        )}
        <button type="button" className="btn small" aria-expanded={asking} data-testid="needsq-ask" onClick={() => setAsking((v) => !v)}>
          {asking ? 'Hide questions' : askButtonLabel(asked)}
        </button>
        {!isPlan && !changing && (
          <button type="button" className="btn small" disabled={busy || answering} data-testid="needsq-changes" title="The agent makes your changes, then gates and review run again" onClick={() => { setChange((c) => c || lastQuestion); setChanging(true); setRejecting(false); }}>
            Request changes…
          </button>
        )}
        {!rejecting && (
          <button type="button" className="btn small" disabled={busy || answering} data-testid="needsq-reject" onClick={() => { if (isPlan) setComment((c) => c || lastQuestion); setRejecting(true); setChanging(false); }}>
            {isPlan ? 'Revise plan…' : 'Reject…'}
          </button>
        )}
      </div>
      {open && isPlan && (
        <Markdown className="md-box needsq-plan" testid="needsq-plan" text={it.plan || '(the plan is not available here: open the session)'} />
      )}
      {rejecting && (
        <div className="needsq-reject">
          <textarea
            rows={2}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder={isPlan ? 'What should change in the plan? The agent plans again with this.' : 'Reason (optional). The session stops.'}
            aria-label={isPlan ? 'What should change in the plan' : 'Reason for rejecting the PR'}
            data-testid="needsq-comment"
            autoFocus
          />
          <div className="needsq-actions">
            <button
              type="button"
              className="btn danger small"
              disabled={busy || answering || (isPlan && !comment.trim())}
              data-testid="needsq-reject-confirm"
              onClick={() => void run(() => (isPlan ? api.rejectPlan(it.taskId, comment.trim()) : api.rejectPR(it.taskId, comment.trim() || undefined)))}
            >
              {isPlan ? 'Plan again with this' : 'Reject and stop'}
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setRejecting(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {changing && (
        <div className="needsq-reject" data-testid="needsq-changes-form">
          <textarea rows={2} value={change} onChange={(e) => setChange(e.target.value)} placeholder="What should the agent change? It works on top of what is there, then gates and review run again." aria-label="What the agent should change" data-testid="needsq-changes-text" maxLength={4000} autoFocus />
          <div className="needsq-actions">
            <button type="button" className="btn primary small" disabled={busy || answering || !change.trim()} data-testid="needsq-changes-confirm" onClick={() => void run(() => api.requestPRChanges(it.taskId, change.trim()))}>
              Send back to the agent
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setChanging(false)}>
              Cancel
            </button>
            <span className="muted small">The session keeps running and comes back here for approval.</span>
          </div>
        </div>
      )}
      {asking && <AskAgent taskId={it.taskId} kind={it.kind} onBusy={setAnswering} onCount={setAsked} onLast={setLastQuestion} />}
      <ErrorNote error={error} />
    </li>
  );
}

export function NeedsQueue({ b, onSelect, onDecided }: { b: BoardData; onSelect: (taskId: string) => void; onDecided: () => void }) {
  const [all, setAll] = useState(false);
  // An event may name a session that has ended since: finished sessions are known by #seq too.
  const sessions = [...b.sessions, ...(b.finished ?? [])];
  const items = needsItems(b);
  if (items.length === 0)
    return (
      <p className="needsq-none muted small" data-testid="needsq-empty">
        Nothing needs you right now.
      </p>
    );
  const shown = all ? items : items.slice(0, NEEDS_VISIBLE);
  const several = (b.coordinators ?? []).length > 1;
  return (
    <section className="needsq" aria-label="Needs you" data-testid="needsq">
      <h2 className="needsq-heading">
        Needs you <span className="needsq-count" data-testid="needsq-count">{items.length}</span>
      </h2>
      <ul className="needsq-list">
        {shown.map((it) =>
          it.kind === 'proposal' ? (
            <li key={it.key} className="needsq-item needsq-wrap" data-testid="needsq-item" data-kind="proposal">
              <span className="needsq-from mono small">@coordinator{several ? ` · epic #${it.coordinator.seq}` : ''}</span>
              <ul className="needsq-inner">
                <ProposalCard p={it.proposal} known={coordinatorKnown(it.coordinator)} approvals={epicApprovals(it.coordinator)} sessionFlow={it.coordinator.sessionFlow} onDecided={onDecided} />
              </ul>
            </li>
          ) : it.kind === 'event' ? (
            <li key={it.key} className="needsq-item needsq-wrap" data-testid="needsq-item" data-kind="event">
              <ul className="needsq-inner">
                <EventCard e={it.event} sessions={sessions} onDecided={onDecided} />
              </ul>
            </li>
          ) : (
            <ApprovalItem key={it.key} it={it} onSelect={onSelect} onDecided={onDecided} />
          ),
        )}
      </ul>
      {items.length > NEEDS_VISIBLE && (
        <button type="button" className="btn small needsq-more" data-testid="needsq-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show ${items.length - NEEDS_VISIBLE} more`}
        </button>
      )}
    </section>
  );
}
