import { Link } from 'react-router-dom';
import { currentStepOf, sessionGroup, stepLabel, type BoardSession } from '../lib/board';
import { cardAgents, isLive, sessionStatus } from '../lib/boardFlow';
import { sessionDeps, sessionNow } from '../lib/boardLayout';
import { sessionTitle } from '../lib/sessions';

/* B-085 / B-100: a session as a compact dispatch card (#seq + title, flow, step bar, now, dependency, status).
   Clicking it selects the session: its swimlane is shown in the wide block below the diagram (board/SessionSwimlane.tsx).
   B-101: the agents of the session with their state (from the same swimlane); the status dot pulses (`live`) while an
   agent works or the session needs you. Inside the <button> only phrasing elements, so the list is spans with list roles. */
export function SessionCard({ s, selected, onSelect }: { s: BoardSession; selected: boolean; onSelect: (taskId: string) => void }) {
  const cur = currentStepOf(s);
  const agents = cardAgents(s);
  const live = isLive(s);
  const now = sessionNow(s);
  const deps = sessionDeps(s);
  const group = sessionGroup(s);
  const status = sessionStatus(s);
  const stepsText = s.steps.map((st) => `${stepLabel(st.key)} ${st.status}`).join(', ');
  return (
    <li
      className={`board-card group-${group}${selected ? ' is-selected' : ''}`}
      data-testid="board-session"
      data-task-id={s.taskId}
      data-seq={s.seq}
      data-group={group}
      data-current-step={cur ?? ''}
      data-selected={String(selected)}
    >
      <button type="button" className="board-card-select" aria-pressed={selected} data-testid="board-session-select" onClick={() => onSelect(s.taskId)}>
        <span className="board-card-top">
          <strong className="board-card-seq mono">#{s.seq}</strong>
          <span className={`board-now-dot now-${now.kind}${now.tone ? ` agent-${now.tone}` : ''}${live ? ' live' : ''}`} aria-hidden="true" data-testid="board-session-dot" data-live={String(live)} />
        </span>
        <span className="board-card-title">{sessionTitle(s, 60)}</span>
        <span className="mono board-flow small">flow {s.flow}</span>
        <span className="card-agents" role="list" aria-label="Agents" data-testid="board-session-agents">
          {agents.map((a) => (
            <span
              key={a.key}
              role="listitem"
              className={`card-agent agent-${a.tone} state-${a.state}`}
              data-testid="board-session-agent"
              data-agent={a.key}
              data-tone={a.tone}
              data-state={a.state}
              title={`${a.name}${a.sub ? ` · ${a.sub}` : ''} · ${a.text}`}
            >
              <span className={`card-agent-dot${a.state === 'running' ? ' live' : ''}`} aria-hidden="true" />
              <span className="card-agent-name mono">
                {a.name}
                {a.sub && <span className="card-agent-sub"> · {a.sub}</span>}
              </span>
              <span className="card-agent-state">{a.text}</span>
            </span>
          ))}
        </span>
        <span className="board-segs" role="img" aria-label={`Steps: ${stepsText}`}>
          {s.steps.map((st) => (
            <span
              key={st.key}
              className={`board-seg step-${st.status}${st.key === cur ? ' current' : ''}`}
              title={`${stepLabel(st.key)}${st.iteration ? ` ×${st.iteration}` : ''} · ${st.status}`}
              data-testid="board-step"
              data-step={st.key}
              data-status={st.status}
              data-current={st.key === cur ? 'true' : 'false'}
            />
          ))}
        </span>
        <span className={`board-now small now-${now.kind}${now.tone ? ` agent-${now.tone}` : ''}`} data-testid="board-session-now" data-kind={now.kind}>
          <span className="muted">now</span> {now.text}
        </span>
        <span className="board-card-badges">
          {deps && (
            <span className="badge tone-wait" data-testid="board-session-deps">
              {deps}
            </span>
          )}
          <span className={`badge tone-${status.tone}`} data-testid="board-session-status" data-status={status.key}>
            {status.text}
          </span>
        </span>
      </button>
      <Link to={`/tasks/${s.taskId}`} className="board-card-open small" data-testid="board-session-link" aria-label={`Open session #${s.seq}`}>
        open ›
      </Link>
    </li>
  );
}
