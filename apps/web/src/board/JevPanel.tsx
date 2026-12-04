import { confidenceText, hasJevCalls, windowText, type BoardStats } from '../lib/boardPanels';

/** B-088: Jev (the Decider) counters: calls, fallbacks / errors, p50 confidence against the threshold. */
export function JevPanel({ stats }: { stats: BoardStats | undefined }) {
  const j = stats?.jev;
  return (
    <section aria-label="Jev" className="flow-box box-jev" data-testid="jev-panel">
      <h2 className="section-title">
        Jev · decider {stats && <span className="muted small">{windowText(stats.windowHours)}</span>}
      </h2>
      <p className="flow-box-sub muted small">typed yes/no &amp; choice · below the threshold → fallback rule or ask you</p>
      {!j || !hasJevCalls(j) ? (
        <p className="muted small" data-testid="jev-empty">
          no decider calls yet
        </p>
      ) : (
        <dl className="panel-kv">
          <div>
            <dt>decider calls</dt>
            <dd data-testid="jev-calls">{j.calls}</dd>
          </div>
          <div>
            <dt>fallbacks</dt>
            <dd data-testid="jev-fallbacks">{j.fallbacks}</dd>
          </div>
          <div>
            <dt>errors</dt>
            <dd data-testid="jev-errors">{j.errors}</dd>
          </div>
          <div>
            <dt>p50 confidence</dt>
            <dd data-testid="jev-p50" data-below={j.p50Confidence !== null && j.p50Confidence < j.threshold ? 'true' : 'false'}>
              {confidenceText(j)}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}
