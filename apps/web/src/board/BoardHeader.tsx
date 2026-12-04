import { Fragment } from 'react';
import { useLoad } from '../hooks';
import { api } from '../lib/api';
import type { BoardData } from '../lib/board';
import { bannerParts, boardEpics, boardLegend, boardSummary } from '../lib/boardLayout';

/* B-084: summary line ("project · epic · n child sessions · slots"), the rule banner and the agent colour legend.
   B-098: a signed-off epic stays while its child sessions are on the board. B-100: the banner phrases in their role colour. */
export function BoardHeader({ b }: { b: BoardData }) {
  // Project names only label the summary: a failed load falls back to the short id.
  const projects = useLoad(() => api.projects());
  const names = Object.fromEntries((projects.data ?? []).map((p) => [p.id, p.name]));
  const parts = boardSummary(b, names);
  const epics = boardEpics(b);
  const legend = boardLegend(b.sessions, epics);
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
        {bannerParts(epics).map((p, i) => (
          <Fragment key={p.text}>
            {i > 0 && <span className="muted"> · </span>}
            <span className={p.tone ? `banner-role agent-${p.tone}` : undefined} data-tone={p.tone ?? ''}>
              {p.text}
            </span>
          </Fragment>
        ))}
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
