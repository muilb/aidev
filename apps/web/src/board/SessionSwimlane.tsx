import { Link } from 'react-router-dom';
import type { BoardEvent, BoardSession } from '../lib/board';
import { swimlaneSub, swimlaneTitle } from '../lib/boardFlow';
import { agentTone } from '../lib/boardLayout';
import { latestHandoff } from '../lib/swimlane';
import { Swimlane } from '../Swimlane';

const LEGEND = [
  { key: 'pending', label: 'to do', cls: 'cell-pending' },
  { key: 'next', label: 'next', cls: 'cell-next' },
  { key: 'running', label: 'running', cls: 'cell-running' },
  { key: 'done', label: 'done', cls: 'cell-done' },
  { key: 'fail', label: 'fail ↺', cls: 'cell-fail' },
  { key: 'needs-you', label: 'needs you', cls: 'cell-needs-you' },
  { key: 'skipped', label: 'skipped', cls: 'cell-skipped' },
] as const;

/* B-100: the swimlane of the selected session, in one full-width block below the flow diagram.
   B-103: no step chips above it (the swimlane columns are the steps; one vocabulary). */
export function SessionSwimlane({ s, events }: { s: BoardSession; events: BoardEvent[] }) {
  const subOf = (key: string) =>
    key === 'implementer' || key === 'reviewer' ? [s.agents[key].provider, s.agents[key].model].filter(Boolean).join(' · ') : key === 'you' ? 'approvals' : key === 'orchestrator' ? 'gates · PR' : key === 'jev' ? 'decider' : undefined;
  return (
    <section className="board-swimblock" aria-label={`Swimlane of #${s.seq}`} data-testid="board-swimlane" data-task-id={s.taskId}>
      <div className="board-swimblock-head">
        <h2 className="board-swimblock-title" data-testid="board-swimlane-title">
          {swimlaneTitle(s)}
        </h2>
        <span className="mono small muted">{swimlaneSub(s)}</span>
        <Link to={`/tasks/${s.taskId}`} className="small board-swimblock-open" data-testid="board-swimlane-open">
          Open session #{s.seq} ›
        </Link>
        <ul className="swim-legend small" aria-label="Cell colours" data-testid="board-swimlane-legend">
          {LEGEND.map((l) => (
            <li key={l.key}>
              <span className={`swim-key ${l.cls}`} aria-hidden="true" /> {l.label}
            </li>
          ))}
        </ul>
      </div>
      <Swimlane steps={s.flowSteps ?? []} events={s.audit ?? []} handoff={latestHandoff(events, s.taskId)} taskId={s.taskId} toneOf={(k) => agentTone(k, s)} subOf={subOf} />
    </section>
  );
}
