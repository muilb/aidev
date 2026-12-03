import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import {
  currentStepOf,
  logLine,
  lockText,
  sessionGroup,
  sessionLabels,
  sortSessions,
  stepLabel,
  type BoardEvent,
  type BoardSession,
} from '../lib/board';
import { formatDateTime } from '../lib/format';
import { sessionTitle, slotsText } from '../lib/sessions';
import { latestHandoff } from '../lib/swimlane';
import { Swimlane } from '../Swimlane';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { DecisionInbox } from '../board/DecisionInbox';
import { HandoffOutbox } from '../board/HandoffOutbox';
import { JevPanel } from '../board/JevPanel';
import { OrchestratorPanel } from '../board/OrchestratorPanel';
import type { BoardPanelsData } from '../lib/boardPanels';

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
