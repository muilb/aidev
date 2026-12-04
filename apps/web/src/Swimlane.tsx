import { agentTone } from './lib/boardLayout';
import { JEV_THRESHOLD, buildSwimlane, cellLabel, cellNote, jevText, votesText, type SwimEvent, type SwimStep, type SwimStepKind } from './lib/swimlane';

/** What kind of step a column is, in the words of the row that owns it: "you" (approval), "gate", "pr", else "agent". */
const columnKind = (kind: SwimStepKind): string => (kind === 'approval' ? 'you' : kind === 'gate' || kind === 'pr' ? kind : 'agent');

/**
 * B-071: the swimlane of one session (Live board and the Flow tab of Session detail). Pure render of `buildSwimlane`.
 * B-085: each row head carries its agent colour (`toneOf`, default `agentTone`, the same as the board legend) and an optional
 * sub line (`subOf`, e.g. the provider).
 * B-103: the table fills the width; a column head is "n · kind" over the step name and the columns at work are tinted; a
 * cell says its state in words with a second line (gates, provider, what is asked of you); the user's approvals are the
 * first row. The "Running now" column and footer item are gone: the tinted column and the RUNNING cell already say it.
 */
export function Swimlane({
  steps,
  events,
  handoff,
  taskId,
  toneOf = (k) => agentTone(k),
  subOf,
}: {
  steps: readonly SwimStep[];
  events: readonly SwimEvent[];
  handoff?: string | null;
  taskId?: string;
  toneOf?: (rowKey: string) => string;
  subOf?: (rowKey: string) => string | undefined;
}) {
  if (steps.length === 0) return <p className="muted small" data-testid="swimlane-empty">The flow of this session is not available.</p>;
  const lane = buildSwimlane(steps, events);
  const active = new Set(lane.runningNow.map((x) => x.stepId));
  const stepOf = (id: string) => steps.find((s) => s.id === id);
  return (
    <div className="swimlane" data-testid="swimlane" data-task-id={taskId} data-active={String(lane.active)}>
      <div className="swim-scroll">
        {/* fixed layout: every step column gets the same share; below ~92 px a column the block scrolls sideways */}
        <table className="swim-table" style={{ minWidth: 140 + lane.columns.length * 88 }}>
          <thead>
            <tr>
              <th scope="col" className="swim-corner" />
              {lane.columns.map((c, i) => (
                <th key={c.id} scope="col" className={`swim-col${active.has(c.id) ? ' is-active' : ''}`} data-testid="swimlane-col" data-step={c.id} data-kind={c.kind} data-active={String(active.has(c.id))}>
                  <span className="swim-col-kind mono">
                    {i + 1} · {columnKind(c.kind)}
                  </span>
                  <span className="swim-col-name">{c.label}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lane.rows.map((r) => {
              const busy = lane.runningNow.some((x) => x.row === r.key);
              return (
                <tr key={r.key} data-testid="swimlane-row" data-row={r.key} data-kind={r.kind} data-busy={String(busy)}>
                  <th scope="row" className={`swim-rowhead agent-${toneOf(r.key)}`} data-tone={toneOf(r.key)}>
                    <span className="swim-rowname">
                      {r.label}
                      {busy && <span className="swim-rowdot live" aria-hidden="true" />}
                    </span>
                    {subOf?.(r.key) && <span className="swim-rowsub">{subOf(r.key)}</span>}
                  </th>
                  {r.cells.map((c) => {
                    const note = r.kind === 'jev' ? (c.detail ?? '') : cellNote(stepOf(c.stepId), c);
                    const jevTone = r.kind === 'jev' && c.status !== 'none' ? (c.status === 'fail' ? ' cell-fail' : c.fallback ? ' cell-fallback' : '') : '';
                    return (
                      <td
                        key={c.stepId}
                        className={`swim-cell cell-${c.status}${c.next ? ' is-next' : ''}${jevTone}`}
                        data-testid="swimlane-cell"
                        data-step={c.stepId}
                        data-status={c.status}
                        data-loops={c.loops}
                        data-next={String(c.next)}
                        data-fallback={c.fallback ? 'true' : undefined}
                      >
                        {c.status !== 'none' && (
                          <>
                            <span className="swim-state">{cellLabel(c, r.kind)}</span>
                            {note && <span className="swim-note mono">{note}</span>}
                            {c.votes && (
                              <span className="swim-note swim-votes" data-testid="swimlane-votes" data-merge={c.merge}>
                                {votesText(c.votes) || 'no votes yet'} · {c.merge}
                              </span>
                            )}
                          </>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="swim-foot small">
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
