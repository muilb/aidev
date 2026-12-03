import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { BoardData, BoardSession } from '../lib/board';
import { dispatchText, isWorking, latestProposal, signoffLines } from '../lib/boardFlow';
import { sessionNow, type BoardEpic, type SessionGroup } from '../lib/boardLayout';
import { hasJevCalls, type BoardPanelsData } from '../lib/boardPanels';
import { flowWires, travelSeconds, type Box, type FlowWires, type MotionPath } from '../lib/boardWires';
import { DecisionInbox } from './DecisionInbox';
import { HandoffOutbox } from './HandoffOutbox';
import { JevPanel } from './JevPanel';
import { OrchestratorPanel } from './OrchestratorPanel';
import { SessionGroups } from './SessionGroups';

/** Parts of the diagram the connectors join (looked up inside the diagram). */
const PARTS = {
  proposal: '[data-testid=flow-proposal]',
  inbox: '[data-testid=decision-inbox]',
  orchestrator: '[data-testid=orchestrator-panel]',
  asks: '.flow-asks',
  jev: '[data-testid=jev-panel]',
  dispatch: '[data-testid=board-dispatch]',
  sessions: '.flow-sessions',
  signoff: '[data-testid=flow-signoff]',
  outbox: '[data-testid=handoff-outbox]',
} as const;
const CARD = '[data-testid=board-session]';
const TITLE = '[data-testid=board-session-group-title]';

/**
 * B-101 (D-168): measure the boxes of the diagram (relative to it) and turn them into connector paths (lib/boardWires.ts).
 * Measured after every render (state only changes when a path does) and again when the diagram, a part or a card changes
 * size (ResizeObserver; `cardKey` re-observes when the set of cards changes) and once the web fonts are in.
 */
function useFlowWires(ref: RefObject<HTMLDivElement | null>, titled: boolean, cardKey: string): FlowWires | null {
  const [wires, setWires] = useState<FlowWires | null>(null);
  const last = useRef('');
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const o = el.getBoundingClientRect();
    const rel = (n: Element | null): Box | null => {
      if (!n) return null;
      const r = n.getBoundingClientRect();
      return r.width === 0 && r.height === 0 ? null : { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
    };
    const parts = Object.fromEntries(Object.entries(PARTS).map(([k, sel]) => [k, rel(el.querySelector(sel))]));
    const cards = [...el.querySelectorAll<HTMLElement>(CARD)].flatMap((n) => {
      const box = rel(n);
      return box ? [{ id: n.dataset.taskId ?? '', box }] : [];
    });
    const titles = [...el.querySelectorAll(TITLE)].flatMap((n) => rel(n) ?? []);
    const next = flowWires({ ...parts, cards, titled, titles });
    const key = JSON.stringify(next);
    if (key !== last.current) {
      last.current = key;
      setWires(next);
    }
  }, [ref, titled]);
  useLayoutEffect(measure);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    el.querySelectorAll([...Object.values(PARTS), CARD].join(',')).forEach((n) => ro.observe(n));
    let alive = true;
    void document.fonts?.ready.then(() => alive && measure());
    return () => {
      alive = false;
      ro.disconnect();
    };
  // `wires` too: a part that mounts later (proposal, sign-off, inbox) changes the wires, so it gets observed.
  }, [ref, measure, cardKey, wires]);
  return wires;
}

/** A dot travelling along a measured connector (CSS offset-path; off under prefers-reduced-motion). */
function Dot({ path, className, delay = 0, testId }: { path: MotionPath; className: string; delay?: number; testId: string }) {
  const style: CSSProperties = { offsetPath: `path('${path.d}')`, animationDuration: `${travelSeconds(path.len)}s`, animationDelay: `${delay}s` };
  return <span className={`flow-dot ${className}`} style={style} data-testid={testId} />;
}

/** The connectors (SVG, behind the boxes) and, only where something really happens, the travelling dots. */
function FlowWiresLayer({ wires, proposalOpen, jevActive, working }: { wires: FlowWires | null; proposalOpen: boolean; jevActive: boolean; working: BoardSession[] }) {
  if (!wires) return null;
  return (
    <>
      <svg className="flow-wires" aria-hidden="true" focusable="false" data-testid="flow-wires" data-stacked={String(wires.stacked)}>
        <g transform="translate(0.5 0.5)">
          {wires.wires.map((w) => (
            <path key={w.key} className={`flow-wire wire-${w.kind}`} d={w.d} data-wire={w.kind} data-key={w.key} data-card={w.cardId} />
          ))}
        </g>
      </svg>
      <div className="flow-dots" aria-hidden="true">
        {proposalOpen && wires.proposal && <Dot path={wires.proposal} className="dot-proposal" testId="flow-dot-proposal" />}
        {jevActive && wires.asks && <Dot path={wires.asks} className="dot-asks" testId="flow-dot-asks" />}
        {working.map((s, i) => {
          const path = wires.cards[s.taskId];
          const tone = sessionNow(s).tone;
          return path ? <Dot key={s.taskId} path={path} className={`dot-card${tone ? ` agent-${tone}` : ''}`} delay={i * 0.4} testId="flow-dot-card" /> : null;
        })}
      </div>
    </>
  );
}

/*
 * B-100: the flow diagram of the Live board (docs/design/CrossSession.dc.html): @coordinator proposal + Decision inbox,
 * Orchestrator ⇄ Jev, the dispatch strip, the session cards, then back to @coordinator (epic sign-off) + Handoff outbox.
 * Without an epic the coordinator boxes are left out. B-101: the connectors are one SVG overlay drawn from the measured
 * boxes (every card of every group gets its line), with dots moving only along lines where something happens: an open
 * proposal, a card whose agent works, Jev called in the stats window.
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
  const ref = useRef<HTMLDivElement>(null);
  const titled = groups.some((g) => g.title !== null);
  const wires = useFlowWires(ref, titled, groups.map((g) => `${g.key}:${g.sessions.map((s) => s.taskId).join(',')}`).join('|'));
  const working = b.sessions.filter(isWorking);
  return (
    <div className="flow" data-testid="board-flow" ref={ref}>
      <FlowWiresLayer wires={wires} proposalOpen={proposal !== null} jevActive={!!b.stats && hasJevCalls(b.stats.jev)} working={working} />
      <div className="flow-row flow-top">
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
      <div className="flow-row flow-pair">
        <OrchestratorPanel stats={b.stats} />
        <div className="flow-asks small" aria-hidden="true">
          <span>asks</span>
          <span className="flow-asks-gap" />
          <span>answers</span>
        </div>
        <JevPanel stats={b.stats} />
      </div>
      <p className="flow-dispatch mono small" data-testid="board-dispatch">
        {dispatchText(b.sessions, epics.length > 0)}
      </p>
      <section className="flow-sessions" aria-label="Sessions">
        <SessionGroups groups={groups} selectedId={selectedId} onSelect={onSelect} />
      </section>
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
