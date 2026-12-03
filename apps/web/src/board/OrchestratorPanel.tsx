import { gateText, windowText, type BoardStats } from '../lib/boardPanels';

/** B-088: board-wide orchestrator counters (gate runs, approvals waiting, PRs created) over the stats window. */
export function OrchestratorPanel({ stats }: { stats: BoardStats | undefined }) {
  return (
    <section aria-label="Orchestrator" data-testid="orchestrator-panel">
      <h2 className="section-title">
        Orchestrator {stats && <span className="muted small">{windowText(stats.windowHours)}</span>}
      </h2>
      {!stats ? (
        <p className="muted small">No stats.</p>
      ) : (
        <dl className="panel-kv">
          <div>
            <dt>gate runs</dt>
            <dd data-testid="orch-gates">{gateText(stats.orchestrator)}</dd>
          </div>
          <div>
            <dt>approvals waiting</dt>
            <dd data-testid="orch-approvals">{stats.orchestrator.approvalsWaiting}</dd>
          </div>
          <div>
            <dt>PRs created</dt>
            <dd data-testid="orch-prs">{stats.orchestrator.prsCreated}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}
