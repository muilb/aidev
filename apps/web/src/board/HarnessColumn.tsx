import { Link } from 'react-router-dom';
import type { BoardData } from '../lib/board';
import { gatesLine, handoffLines, jevLine, lockLines, slotPips, slotsLine } from '../lib/boardHarness';
import { windowText, type BoardPanelsData } from '../lib/boardPanels';

/* B-105 (D-171): the Harness column of the Live board: what the harness does on its own, in a few lines. It replaces the
   flow diagram on this page (the diagram is on the Harness page: "How it works"). A line turns into a warning only when a
   person has something to do (Jev never answers, a gate could not run). */
export function HarnessColumn({ b }: { b: BoardData & BoardPanelsData }) {
  const slots = slotsLine(b.slots);
  const locks = lockLines(b.locks, new Set(b.locks.map((l) => l.projectId)).size > 1);
  const hours = b.stats?.windowHours ?? 24;
  const jev = jevLine(b.stats?.jev, hours);
  const gates = gatesLine(b.stats?.orchestrator);
  return (
    <aside className="board-harness" aria-label="Harness" data-testid="board-harness">
      <div className="harness-head">
        <h2 className="harness-title">Harness</h2>
        <Link to="/harness#how-it-works" className="small" data-testid="harness-how">
          How it works ›
        </Link>
      </div>
      <dl className="harness-list">
        <div data-testid="harness-slots" data-full={String(slots.full)}>
          <dt>slots</dt>
          <dd>
            <strong>{slots.text}</strong>
            <span className="harness-pips" aria-hidden="true">
              {slotPips(b.slots).map((busy, i) => (
                <span key={i} className={`harness-pip${busy ? ' is-busy' : ''}`} />
              ))}
            </span>
            {slots.notes.map((n) => (
              <span key={n} className="harness-note muted">
                {n}
              </span>
            ))}
          </dd>
        </div>
        <div data-testid="harness-locks">
          <dt>gate locks</dt>
          <dd>
            {locks.length === 0 ? (
              <span className="muted">none held or awaited</span>
            ) : (
              locks.map((l) => (
                <span key={l} className="harness-note mono">
                  {l}
                </span>
              ))
            )}
          </dd>
        </div>
        <div data-testid="harness-jev" data-tone={jev.tone} className={jev.tone === 'warn' ? 'harness-warn' : undefined}>
          <dt>Jev · decider</dt>
          <dd>
            <strong className={jev.tone === 'idle' ? 'muted' : undefined}>{jev.text}</strong>
            {jev.hint && <span className="harness-note">{jev.hint}</span>}
            {jev.tone === 'warn' && (
              <Link to="/settings" className="small">
                Open Settings ›
              </Link>
            )}
          </dd>
        </div>
        <div data-testid="harness-gates" data-tone={gates.tone} className={gates.tone === 'warn' ? 'harness-warn' : undefined}>
          <dt>gate runs · {windowText(hours)}</dt>
          <dd>
            <span className={gates.tone === 'idle' ? 'muted' : undefined}>{gates.text}</span>
            {gates.hint && <span className="harness-note">{gates.hint}</span>}
          </dd>
        </div>
        {b.stats && (
          <div data-testid="harness-prs">
            <dt>PRs created · {windowText(hours)}</dt>
            <dd>{b.stats.orchestrator.prsCreated}</dd>
          </div>
        )}
        <div data-testid="harness-handoffs">
          <dt>handoffs</dt>
          <dd>
            {handoffLines(b.handoffs ?? []).map((l) => (
              <span key={l} className={`harness-note${l === 'none' ? ' muted' : ''}`}>
                {l}
              </span>
            ))}
          </dd>
        </div>
        <div>
          <dt>auto-rules</dt>
          <dd className="muted">rebase before PR · gate lock — done without asking</dd>
        </div>
      </dl>
    </aside>
  );
}
