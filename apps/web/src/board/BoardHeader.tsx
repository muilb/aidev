import { useLoad } from '../hooks';
import { api } from '../lib/api';
import type { BoardData } from '../lib/board';
import { bannerText, boardLegend, boardSummary } from '../lib/boardLayout';

/* B-084: summary line ("project · epic · n child sessions · slots"), the rule banner and the agent colour legend. */
export function BoardHeader({ b }: { b: BoardData }) {
  // Project names only label the summary: a failed load falls back to the short id.
  const projects = useLoad(() => api.projects());
  const names = Object.fromEntries((projects.data ?? []).map((p) => [p.id, p.name]));
  const parts = boardSummary(b, names);
  const legend = boardLegend(b.sessions, b.coordinators ?? []);
  return (
    <div className="board-header" data-testid="board-header">
      <p className="board-summary mono small" data-testid="board-summary">
        {parts.map((p, i) => (
          <span key={p.key} data-part={p.key} {...(p.key === 'slots' ? { 'data-testid': 'board-slots' } : {})}>
            {i > 0 && <span className="muted"> · </span>}
            {p.text}
          </span>
        ))}
      </p>
      <div className="board-banner mono" data-testid="board-banner">
        {bannerText(b.coordinators ?? [])}
      </div>
      <ul className="board-legend small" data-testid="board-legend" aria-label="Agent colours">
        {legend.map((l) => (
          <li key={l.key} className={`agent-${l.tone}`} data-testid="board-legend-item" data-agent={l.key} data-tone={l.tone}>
            <span className="agent-swatch" aria-hidden="true" />
            <span className="mono">{l.label}</span> <span className="muted">{l.sub}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
