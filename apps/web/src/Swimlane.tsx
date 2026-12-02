import { JEV_THRESHOLD, buildSwimlane, cellText, jevText, votesText, type SwimEvent, type SwimStep } from './lib/swimlane';

/** B-071: the swimlane of one session (Live board and the Flow tab of Session detail). Pure render of `buildSwimlane`. */
export function Swimlane({ steps, events, handoff, taskId }: { steps: readonly SwimStep[]; events: readonly SwimEvent[]; handoff?: string | null; taskId?: string }) {
  if (steps.length === 0) return <p className="muted small" data-testid="swimlane-empty">The flow of this session is not available.</p>;
  const lane = buildSwimlane(steps, events);
  return (
    <div className="swimlane" data-testid="swimlane" data-task-id={taskId} data-active={String(lane.active)}>
      <div className="swim-scroll">
        <table className="swim-table">
          <thead>
            <tr>
              <th scope="col" className="swim-corner" />
              {lane.columns.map((c) => (
                <th key={c.id} scope="col" data-testid="swimlane-col" data-step={c.id} data-kind={c.kind} title={c.kind}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lane.rows.map((r) => (
              <tr key={r.key} data-testid="swimlane-row" data-row={r.key} data-kind={r.kind}>
                <th scope="row" className="swim-rowhead">
                  {r.label}
                </th>
                {r.cells.map((c) => (
                  <td
                    key={c.stepId}
                    className={`swim-cell cell-${c.status}${c.next ? ' is-next' : ''}`}
                    data-testid="swimlane-cell"
                    data-step={c.stepId}
                    data-status={c.status}
                    data-loops={c.loops}
                    data-next={String(c.next)}
                    title={c.detail}
                  >
                    {c.status === 'none' ? null : r.kind === 'jev' ? <span className="small">{c.detail}</span> : cellText(c)}
                    {c.votes && c.status !== 'none' && (
                      <div className="small muted swim-votes" data-testid="swimlane-votes" data-merge={c.merge}>
                        {votesText(c.votes) || 'no votes yet'} · {c.merge}
                      </div>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="swim-foot small">
        <span data-testid="swimlane-running">
          <span className="muted">Running now</span>{' '}
          {lane.runningNow.length === 0 ? (
            <span className="muted">nothing</span>
          ) : (
            lane.runningNow.map((x) => (
              <span key={x.stepId} className="chip" data-testid="swimlane-running-item" data-step={x.stepId} data-status={x.status}>
                {x.label} · {x.row}
                {x.status === 'needs-you' ? ' · needs you' : ''}
              </span>
            ))
          )}
        </span>
        <span data-testid="swimlane-handoff">
          <span className="muted">Latest handoff</span> {handoff ?? <span className="muted">none</span>}
        </span>
        <span data-testid="swimlane-jev" data-calls={lane.jev.calls} data-fallbacks={lane.jev.fallbacks} data-below={String(lane.jev.belowThreshold)}>
          <span className="muted">JEV</span> {jevText(lane.jev)}
          <span className="muted"> (threshold {JEV_THRESHOLD})</span>
        </span>
      </div>
    </div>
  );
}
