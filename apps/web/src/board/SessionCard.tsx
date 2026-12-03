import { Link } from 'react-router-dom';
import { currentStepOf, sessionGroup, sessionLabels, stepLabel, type BoardEvent, type BoardSession } from '../lib/board';
import { agentTone, sessionAgents, sessionDeps, sessionNow, swimlaneOpenByDefault } from '../lib/boardLayout';
import { sessionTitle } from '../lib/sessions';
import { latestHandoff } from '../lib/swimlane';
import { Swimlane } from '../Swimlane';

/* B-085: a session as a dispatch card: title, flow · agents, now, dependencies, step chips, and its swimlane. */
export function SessionCard({ s, events }: { s: BoardSession; events: BoardEvent[] }) {
  const cur = currentStepOf(s);
  const agents = sessionAgents(s);
  const now = sessionNow(s);
  const deps = sessionDeps(s);
  const group = sessionGroup(s);
  const subOf = (key: string) => (key === 'implementer' || key === 'reviewer' ? [s.agents[key].provider, s.agents[key].model].filter(Boolean).join(' · ') : undefined);
  return (
    <li className={`board-row group-${group}`} data-testid="board-session" data-task-id={s.taskId} data-seq={s.seq} data-group={group} data-current-step={cur ?? ''}>
      <div className="board-row-head">
        <Link to={`/tasks/${s.taskId}`} className="board-row-title" data-testid="board-session-link">
          <strong>#{s.seq}</strong> {sessionTitle(s, 60)}
        </Link>
        {sessionLabels(s).map((l) => (
          <span key={l.key} className={`badge tone-${l.tone}`} data-testid="board-session-label" data-label={l.key}>
            {l.text}
          </span>
        ))}
      </div>
      <div className="board-card-meta small" data-testid="board-session-agents">
        <span className="mono board-flow">{s.flow}</span>
        {agents.map((a) => (
          <span key={a.key} className={`agent-tag mono agent-${a.tone}`} data-agent={a.key} data-tone={a.tone}>
            <span className="agent-swatch" aria-hidden="true" />
            {a.label}
          </span>
        ))}
      </div>
      <div className="board-card-now small">
        <span className={`board-now now-${now.kind}${now.tone ? ` agent-${now.tone}` : ''}`} data-testid="board-session-now" data-kind={now.kind}>
          <span className="board-now-dot" aria-hidden="true" />
          <span className="muted">now</span> {now.text}
        </span>
        {deps && (
          <span className="board-dep" data-testid="board-session-deps">
            <span className="muted">dep</span> {deps}
          </span>
        )}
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
        // Open for running / paused / needs-you sessions; a queued one has run nothing yet, so it starts folded (swimlaneOpenByDefault).
        <details className="board-swim" data-testid="board-swimlane-toggle" open={swimlaneOpenByDefault(s)}>
          <summary>Swimlane · one row per agent</summary>
          <Swimlane steps={s.flowSteps} events={s.audit ?? []} handoff={latestHandoff(events, s.taskId)} taskId={s.taskId} toneOf={(k) => agentTone(k, s)} subOf={subOf} />
        </details>
      )}
    </li>
  );
}
