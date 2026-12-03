import { Link } from 'react-router-dom';
import { currentStepOf, stepLabel, type BoardEvent, type BoardSession } from '../lib/board';
import { swimlaneSub, swimlaneTitle } from '../lib/boardFlow';
import { agentTone } from '../lib/boardLayout';
import { latestHandoff } from '../lib/swimlane';
import { Swimlane } from '../Swimlane';

const LEGEND = [
  { key: 'next', label: 'next', cls: 'cell-none is-next' },
  { key: 'running', label: 'running', cls: 'cell-running' },
  { key: 'done', label: 'done', cls: 'cell-done' },
  { key: 'fail', label: 'fail ↺', cls: 'cell-fail' },
  { key: 'needs-you', label: 'needs you', cls: 'cell-needs-you' },
] as const;

/* B-100: the swimlane of the selected session, in one full-width block below the flow diagram, with its step chips. */
export function SessionSwimlane({ s, events }: { s: BoardSession; events: BoardEvent[] }) {
  const cur = currentStepOf(s);
  const subOf = (key: string) => (key === 'implementer' || key === 'reviewer' ? [s.agents[key].provider, s.agents[key].model].filter(Boolean).join(' · ') : undefined);
  return (
    <section className="board-swimblock" aria-label={`Swimlane of #${s.seq}`} data-testid="board-swimlane" data-task-id={s.taskId}>
      <div className="board-swimblock-head">
        <h2 className="board-swimblock-title" data-testid="board-swimlane-title">
          {swimlaneTitle(s)}
        </h2>
        <span className="mono small muted">{swimlaneSub(s)}</span>
        <ul className="swim-legend small" aria-label="Cell colours" data-testid="board-swimlane-legend">
          {LEGEND.map((l) => (
            <li key={l.key}>
              <span className={`swim-key ${l.cls}`} aria-hidden="true" /> {l.label}
            </li>
          ))}
        </ul>
      </div>
      <div className="board-swimblock-steps">
        <ol className="board-steps" aria-label={`Steps of #${s.seq}`}>
          {s.steps.map((st) => (
            <li key={st.key} className={`board-step step-${st.status}${st.key === cur ? ' current' : ''}`} data-testid="board-selected-step" data-step={st.key} data-status={st.status} data-current={st.key === cur ? 'true' : 'false'}>
              {stepLabel(st.key)}
              {st.iteration ? <span className="step-round"> ×{st.iteration}</span> : null}
            </li>
          ))}
        </ol>
        <Link to={`/tasks/${s.taskId}`} className="small" data-testid="board-swimlane-open">
          Open session #{s.seq} ›
        </Link>
      </div>
      <Swimlane steps={s.flowSteps ?? []} events={s.audit ?? []} handoff={latestHandoff(events, s.taskId)} taskId={s.taskId} toneOf={(k) => agentTone(k, s)} subOf={subOf} />
    </section>
  );
}
