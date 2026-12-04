import { Link } from 'react-router-dom';
import { currentStepOf, depNote, sessionGroup, stepLabel, type BoardSession } from '../lib/board';
import { isLive, sessionStatus } from '../lib/boardFlow';
import { sessionDeps, sessionNow } from '../lib/boardLayout';
import { sessionTitle } from '../lib/sessions';

/* B-085 / B-100: a session as a compact dispatch card. Clicking it selects the session: its swimlane is shown in the wide
   block below the diagram (board/SessionSwimlane.tsx). B-101: the status dot pulses (`live`) while an agent works or the
   session needs you. B-103: the card says each thing once: #seq + title, flow, step bar, ONE status line (the step and who
   works on it, what waits for you, what it waits for) and its dependencies as plain text. */
export function SessionCard({ s, selected, onSelect }: { s: BoardSession; selected: boolean; onSelect: (taskId: string) => void }) {
  const cur = currentStepOf(s);
  const live = isLive(s);
  const now = sessionNow(s);
  const group = sessionGroup(s);
  const status = sessionStatus(s);
  const deps = depNote(status.text, sessionDeps(s));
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
        <span className={`board-card-status tone-${status.tone}`} title={status.text} data-testid="board-session-status" data-status={status.key}>
          {status.text}
        </span>
        {deps && (
          <span className="board-card-deps mono" data-testid="board-session-deps">
            {deps}
          </span>
        )}
      </button>
      <Link to={`/tasks/${s.taskId}`} className="board-card-open small" data-testid="board-session-link" aria-label={`Open session #${s.seq}`}>
        open ›
      </Link>
    </li>
  );
}
