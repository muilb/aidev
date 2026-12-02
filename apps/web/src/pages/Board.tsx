import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import {
  currentStepOf,
  decideBody,
  describeDecideError,
  eventButtons,
  eventTitle,
  firstOptions,
  logLine,
  lockText,
  overlapFiles,
  handoffFindings,
  handoffDirection,
  sessionGroup,
  sessionLabels,
  sortSessions,
  sourceLabel,
  stepLabel,
  taskRef,
  type BoardEvent,
  type BoardSession,
  type DecideAction,
  type DecideFailure,
} from '../lib/board';
import { formatDateTime } from '../lib/format';
import { sessionTitle, slotsText } from '../lib/sessions';
import { latestHandoff } from '../lib/swimlane';
import { Swimlane } from '../Swimlane';
import { CoordinatorStrip } from '../CoordinatorStrip';

const POLL_MS = 5000;

function SessionRow({ s, events }: { s: BoardSession; events: BoardEvent[] }) {
  const cur = currentStepOf(s);
  return (
    <li className="board-row" data-testid="board-session" data-task-id={s.taskId} data-seq={s.seq} data-group={sessionGroup(s)} data-current-step={cur ?? ''}>
      <div className="board-row-head">
        <Link to={`/tasks/${s.taskId}`} className="board-row-title" data-testid="board-session-link">
          <strong>#{s.seq}</strong> {sessionTitle(s, 60)}
        </Link>
        <span className="muted small mono">{s.flow}</span>
        {sessionLabels(s).map((l) => (
          <span key={l.key} className={`badge tone-${l.tone}`} data-testid="board-session-label" data-label={l.key}>
            {l.text}
          </span>
        ))}
      </div>
      <ol className="board-steps" aria-label={`Steps of #${s.seq}`}>
        {s.steps.map((st) => (
          <li key={st.key} className={`board-step step-${st.status}${st.key === cur ? ' current' : ''}`} data-testid="board-step" data-step={st.key} data-status={st.status} data-current={st.key === cur ? 'true' : 'false'}>
            {stepLabel(st.key)}
            {st.iteration ? <span className="step-round"> ×{st.iteration}</span> : null}
          </li>
        ))}
      </ol>
      {s.flowSteps && s.flowSteps.length > 0 && (
        <details className="board-swim" data-testid="board-swimlane-toggle">
          <summary>Swimlane</summary>
          <Swimlane steps={s.flowSteps} events={s.audit ?? []} handoff={latestHandoff(events, s.taskId)} taskId={s.taskId} />
        </details>
      )}
    </li>
  );
}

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
  const sessions = b ? sortSessions(b.sessions) : [];
  return (
    <Page title="Live board" actions={b ? <span className="muted small" data-testid="board-slots">Slots {slotsText(b.slots)}</span> : undefined}>
      <ErrorNote error={board.error} />
      {!b && board.loading && <p className="muted">Loading…</p>}
      {b && (
        <>
          <CoordinatorStrip coordinators={b.coordinators ?? []} onDecided={reload} />
          <div className="board-grid">
            <section aria-label="Sessions">
              <h2 className="section-title">Sessions</h2>
              {sessions.length === 0 ? (
                <Empty>No session is running, waiting or queued.</Empty>
              ) : (
                <ul className="board-rows" data-testid="board-sessions">
                  {sessions.map((s) => (
                    <SessionRow key={s.taskId} s={s} events={b.events} />
                  ))}
                </ul>
              )}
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
          <h2 className="section-title">Harness log</h2>
          {b.harnessLog.length === 0 ? (
            <Empty>Nothing logged yet.</Empty>
          ) : (
            <ul className="board-log" data-testid="board-log">
              {b.harnessLog.map((l) => (
                <li key={l.id} data-testid="board-log-entry" data-type={l.type}>
                  <span className="muted small mono">{formatDateTime(l.ts)}</span> <span className="muted small">{l.actor}</span> {logLine(l)}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Page>
  );
}
