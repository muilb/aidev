import { HANDOFF_STATUS_LABEL, findingsText, handoffRoute, handoffTone, type BoardHandoff } from '../lib/boardPanels';

const TONE_CLASS = { wait: 'tone-wait', ok: 'tone-ok', bad: 'tone-bad', muted: 'tone-idle' } as const;

/** B-089: handoffs awaiting approval and the most recently decided ones (server sends open first). Decisions are made in the inbox. */
export function HandoffOutbox({ handoffs }: { handoffs: BoardHandoff[] }) {
  return (
    <section aria-label="Handoff outbox" data-testid="handoff-outbox">
      <h2 className="section-title">Handoff outbox</h2>
      {handoffs.length === 0 ? (
        <p className="muted small">No handoffs yet.</p>
      ) : (
        <ul className="board-events" data-testid="handoff-list">
          {handoffs.map((h) => (
            <li key={h.id} className="outbox-item" data-testid="handoff-item" data-status={h.status}>
              <span className="mono">{handoffRoute(h)}</span>
              <span className="muted small">{findingsText(h.findingCount)}</span>
              <span className={`badge ${TONE_CLASS[handoffTone(h.status)]}`}>{HANDOFF_STATUS_LABEL[h.status]}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
