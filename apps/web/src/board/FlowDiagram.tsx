import type { BoardData, BoardSession } from '../lib/board';
import { connectorCount, dispatchText, latestProposal, signoffLines } from '../lib/boardFlow';
import type { BoardEpic, SessionGroup } from '../lib/boardLayout';
import type { BoardPanelsData } from '../lib/boardPanels';
import { DecisionInbox } from './DecisionInbox';
import { HandoffOutbox } from './HandoffOutbox';
import { JevPanel } from './JevPanel';
import { OrchestratorPanel } from './OrchestratorPanel';
import { SessionGroups } from './SessionGroups';

/** Vertical connector between two rows of the diagram (decoration). */
const VLine = () => <div className="flow-v" aria-hidden="true" />;

/** A row of vertical connectors between the dispatch strip / the cards and the next row (decoration). */
const Ticks = ({ n }: { n: number }) => (
  <div className="flow-ticks" aria-hidden="true">
    {Array.from({ length: n }, (_, i) => (
      <span key={i} />
    ))}
  </div>
);

/*
 * B-100: the flow diagram of the Live board (docs/design/CrossSession.dc.html): @coordinator proposal + Decision inbox,
 * Orchestrator ⇄ Jev, the dispatch strip, the session cards, then back to @coordinator (epic sign-off) + Handoff outbox.
 * Without an epic the coordinator boxes are left out. Connectors are CSS lines only.
 */
export function FlowDiagram({
  b,
  epics,
  groups,
  selectedId,
  onSelect,
  onDecided,
}: {
  b: BoardData & BoardPanelsData;
  epics: BoardEpic[];
  groups: SessionGroup<BoardSession>[];
  selectedId: string | null;
  onSelect: (taskId: string) => void;
  onDecided: () => void;
}) {
  const coordinators = b.coordinators ?? [];
  const proposal = latestProposal(coordinators);
  return (
    <div className="flow" data-testid="board-flow">
      <div className="flow-row">
        {coordinators.length > 0 && (
          <section className="flow-box box-coord flow-center" aria-label="Coordinator proposal" data-testid="flow-proposal">
            <h2 className="section-title">@coordinator · proposal</h2>
            {proposal ? (
              <p className="flow-proposal-text" data-testid="flow-proposal-text">
                <strong>{proposal.title}</strong>
                {proposal.detail && <>: {proposal.detail}</>}
                {proposal.more > 0 && <span className="muted"> · +{proposal.more} more</span>}
              </p>
            ) : (
              <p className="muted" data-testid="flow-proposal-none">
                no open proposal
              </p>
            )}
            <p className="flow-box-sub muted small">from: session state summaries (no transcripts)</p>
          </section>
        )}
        <DecisionInbox events={b.events} sessions={b.sessions} coordinators={coordinators} locks={b.locks} onDecided={onDecided} />
      </div>
      <VLine />
      <div className="flow-row flow-pair">
        <OrchestratorPanel stats={b.stats} />
        <div className="flow-asks small" aria-hidden="true">
          <span>asks</span>
          <span className="flow-h" />
          <span>answers</span>
        </div>
        <JevPanel stats={b.stats} />
      </div>
      <VLine />
      <p className="flow-dispatch mono small" data-testid="board-dispatch">
        {dispatchText(b.sessions, epics.length > 0)}
      </p>
      <Ticks n={connectorCount(b.sessions.length)} />
      <section className="flow-sessions" aria-label="Sessions">
        <SessionGroups groups={groups} selectedId={selectedId} onSelect={onSelect} />
      </section>
      <Ticks n={connectorCount(b.sessions.length)} />
      <div className="flow-row">
        {epics.length > 0 && (
          <section className="flow-box box-coord flow-center" aria-label="Epic sign-off" data-testid="flow-signoff">
            <h2 className="section-title">back to @coordinator · epic sign-off</h2>
            <ul className="flow-lines small">
              {signoffLines(epics, coordinators).map((l) => (
                <li key={l} data-testid="flow-signoff-line">
                  {l}
                </li>
              ))}
            </ul>
          </section>
        )}
        <HandoffOutbox handoffs={b.handoffs ?? []} />
      </div>
    </div>
  );
}
