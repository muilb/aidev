/* B-101 (D-168): pure geometry of the Live board connectors. The flow diagram (board/FlowDiagram.tsx) measures the real
   boxes of its parts (getBoundingClientRect relative to the diagram) and this turns them into SVG paths, so every line
   starts and ends on a box: proposal → Decision inbox → Orchestrator ⇄ Jev → dispatch strip → each card → sign-off (or the
   Handoff outbox). Paths use only M / H / V, so the same strings serve the SVG lines and the CSS `offset-path` of the
   travelling dots. Coordinates are whole pixels. */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlowBoxes {
  /** "@coordinator · proposal" (absent without an epic). */
  proposal?: Box | null;
  inbox?: Box | null;
  orchestrator?: Box | null;
  /** The "asks / answers" spacer between the orchestrator and Jev. */
  asks?: Box | null;
  jev?: Box | null;
  dispatch?: Box | null;
  /** The cards section (its side padding holds the lanes). */
  sessions?: Box | null;
  /** Every card, of every group, in any order. */
  cards: readonly { id: string; box: Box }[];
  /** Group headings are shown above the cards (an epic is on the board): the dispatch line cannot drop straight onto row 1. */
  titled?: boolean;
  /** The group headings (their text width): the right lane keeps clear of them. */
  titles?: readonly Box[];
  /** "back to @coordinator · epic sign-off" (absent without an epic). */
  signoff?: Box | null;
  outbox?: Box | null;
}

export type WireKind = 'proposal' | 'approve' | 'asks' | 'dispatch' | 'card-in' | 'card-out';

export interface Wire {
  key: string;
  kind: WireKind;
  d: string;
  /** The card a drop ends on (card-in) or starts from (card-out). */
  cardId?: string;
}

export interface MotionPath {
  d: string;
  /** Length in px (the dot's speed follows it). */
  len: number;
}

export interface FlowWires {
  wires: Wire[];
  /** proposal → inbox, for the dot shown while a proposal is open. */
  proposal: MotionPath | null;
  /** orchestrator → Jev, for the back-and-forth dot. */
  asks: MotionPath | null;
  /** dispatch strip → each card's top, by card id. */
  cards: Record<string, MotionPath>;
  /** Cards stacked one per row at full width (phone): a rail on the left with a tick into each card. */
  stacked: boolean;
}

/** Distance of the lanes from the edge of the cards section, and of a row bus from its cards. */
export const LANE = 7;
export const BUS = 5;

const r = (n: number) => Math.round(n);
const cx = (b: Box) => b.x + b.w / 2;
const bottom = (b: Box) => b.y + b.h;
const right = (b: Box) => b.x + b.w;

/** A path from a list of points joined by straight (horizontal / vertical) segments; repeated points are dropped. */
function poly(points: readonly (readonly [number, number])[]): MotionPath {
  const pts: [number, number][] = [];
  for (const [x, y] of points) {
    const p: [number, number] = [r(x), r(y)];
    const last = pts[pts.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) continue;
    const prev = pts[pts.length - 2];
    // Three points on one vertical / horizontal line: keep the ends only.
    if (prev && last && ((prev[0] === last[0] && last[0] === p[0]) || (prev[1] === last[1] && last[1] === p[1]))) pts[pts.length - 1] = p;
    else pts.push(p);
  }
  let d = `M${pts[0]![0]},${pts[0]![1]}`;
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const [px, py] = pts[i - 1]!;
    const [x, y] = pts[i]!;
    if (y === py) d += ` H${x}`;
    else if (x === px) d += ` V${y}`;
    else d += ` L${x},${y}`;
    len += Math.abs(x - px) + Math.abs(y - py);
  }
  return { d, len };
}

/** From a point on the bottom of one box to a point on the top of another: down, across at `ym` (default half way), down. */
function elbow(x1: number, y1: number, x2: number, y2: number, ym = (y1 + y2) / 2): MotionPath {
  return poly([
    [x1, y1],
    [x1, ym],
    [x2, ym],
    [x2, y2],
  ]);
}

interface Row {
  top: number;
  bottom: number;
  cards: { id: string; box: Box }[];
}

/** Cards in visual rows (same top within 4 px), top to bottom, left to right. */
export function cardRows(cards: readonly { id: string; box: Box }[]): Row[] {
  const sorted = [...cards].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const rows: Row[] = [];
  for (const c of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(c.box.y - row.top) <= 4) {
      row.cards.push(c);
      row.bottom = Math.max(row.bottom, bottom(c.box));
    } else rows.push({ top: c.box.y, bottom: bottom(c.box), cards: [c] });
  }
  for (const row of rows) row.cards.sort((a, b) => a.box.x - b.box.x);
  return rows;
}

/**
 * The connectors of the flow diagram for the measured boxes. Rows above the cards: proposal → inbox (side by side or
 * stacked), inbox → orchestrator, orchestrator ⇄ Jev, orchestrator row → dispatch strip.
 *
 * Cards: one row and no group heading → a bus straight under the strip with a drop onto each card's top centre (as in the
 * design). Several rows or group headings → the trunk turns into a lane on the left padding of the cards section, and each
 * row gets its own bus just above its cards, so no line crosses a card or a heading. Out of the cards: a drop from each
 * card's bottom centre onto a bus under its row, into a lane just right of the rightmost card or heading (at most the right
 * padding of the section; one row: straight down), then to the top
 * of the bottom target (sign-off, else the outbox). Stacked cards (phone): one rail on the left with a tick into each card,
 * running on to the bottom target. No cards → no card lines.
 */
export function flowWires(b: FlowBoxes): FlowWires {
  const wires: Wire[] = [];
  const add = (key: string, kind: WireKind, p: MotionPath, cardId?: string) => wires.push({ key, kind, d: p.d, ...(cardId ? { cardId } : {}) });
  let proposal: MotionPath | null = null;
  let asks: MotionPath | null = null;
  const cardPaths: Record<string, MotionPath> = {};

  const { proposal: pb, inbox, orchestrator: orch, jev, dispatch } = b;
  if (pb && inbox) {
    const sideBySide = inbox.x >= right(pb) - 1;
    proposal = sideBySide
      ? poly([
          [right(pb), Math.max(pb.y, inbox.y) + Math.min(pb.h, inbox.h) / 2],
          [inbox.x, Math.max(pb.y, inbox.y) + Math.min(pb.h, inbox.h) / 2],
        ])
      : elbow(cx(pb), bottom(pb), cx(inbox), inbox.y);
    add('proposal', 'proposal', proposal);
  }
  if (inbox && orch) {
    // Proposal and inbox side by side: go across below the taller of the two.
    const rowBottom = Math.max(bottom(inbox), pb && inbox.x >= right(pb) - 1 ? bottom(pb) : 0);
    add('approve', 'approve', elbow(cx(inbox), bottom(inbox), cx(orch), orch.y, (rowBottom + orch.y) / 2));
  }
  if (orch && jev) {
    const sideBySide = jev.x >= right(orch) - 1;
    if (sideBySide) {
      const y = b.asks ? b.asks.y + b.asks.h / 2 : Math.max(orch.y, jev.y) + Math.min(orch.h, jev.h) / 2;
      asks = poly([
        [right(orch), y],
        [jev.x, y],
      ]);
    } else {
      const x = b.asks ? cx(b.asks) : cx(orch);
      asks = poly([
        [x, bottom(orch)],
        [x, jev.y],
      ]);
    }
    add('asks', 'asks', asks);
  }
  if (orch && dispatch) {
    const from = jev ? Math.max(bottom(orch), bottom(jev)) : bottom(orch);
    add('dispatch', 'dispatch', elbow(cx(orch), from, cx(dispatch), dispatch.y));
  }

  const rows = cardRows(b.cards);
  if (!dispatch || rows.length === 0) return { wires, proposal, asks, cards: cardPaths, stacked: false };

  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const sec = b.sessions ?? { x: Math.min(...b.cards.map((c) => c.box.x)) - 2 * LANE, y: first.top, w: 0, h: last.bottom - first.top };
  const secW = sec.w || Math.max(...b.cards.map((c) => right(c.box))) + 2 * LANE - sec.x;
  const laneL = sec.x + LANE;
  // The right lane runs just right of the cards (and of any heading), not at the far edge of a half-empty section.
  const rightmost = Math.max(...b.cards.map((c) => right(c.box)), ...(b.titles ?? []).map(right));
  const laneR = Math.min(sec.x + secW - LANE, rightmost + LANE);
  const sx = cx(dispatch);
  const sy = bottom(dispatch);
  const y0 = (sy + Math.min(sec.y, first.top)) / 2;
  const target = b.signoff ?? b.outbox ?? null;
  const secBottom = Math.max(bottom(sec), last.bottom);
  const y1 = target ? (secBottom + target.y) / 2 : 0;
  const stacked = rows.length > 1 && rows.every((row) => row.cards.length === 1) && b.cards.every((c) => c.box.w >= 0.6 * secW);

  if (stacked) {
    const tickY = (c: { box: Box }) => c.box.y + Math.min(18, c.box.h / 2);
    const lastTick = tickY(last.cards[0]!);
    add('trunk', 'dispatch', poly([[sx, sy], [sx, y0], [laneL, y0], [laneL, lastTick]]));
    for (const row of rows) {
      const c = row.cards[0]!;
      add(`in-${c.id}`, 'card-in', poly([[laneL, tickY(c)], [c.box.x, tickY(c)]]), c.id);
      cardPaths[c.id] = poly([[sx, sy], [sx, y0], [laneL, y0], [laneL, tickY(c)], [c.box.x, tickY(c)]]);
    }
    if (target) add('out', 'card-out', poly([[laneL, lastTick], [laneL, y1], [cx(target), y1], [cx(target), target.y]]));
    return { wires, proposal, asks, cards: cardPaths, stacked };
  }

  // Into the cards.
  const direct = rows.length === 1 && !b.titled && !(b.titles ?? []).length;
  if (direct) {
    const busY = y0;
    const xs = [sx, ...first.cards.map((c) => cx(c.box))];
    add('trunk', 'dispatch', poly([[sx, sy], [sx, busY]]));
    add('bus-in-0', 'dispatch', poly([[Math.min(...xs), busY], [Math.max(...xs), busY]]));
    for (const c of first.cards) {
      add(`in-${c.id}`, 'card-in', poly([[cx(c.box), busY], [cx(c.box), c.box.y]]), c.id);
      cardPaths[c.id] = poly([[sx, sy], [sx, busY], [cx(c.box), busY], [cx(c.box), c.box.y]]);
    }
  } else {
    const busY = (row: Row) => row.top - BUS;
    add('trunk', 'dispatch', poly([[sx, sy], [sx, y0], [laneL, y0], [laneL, busY(last)]]));
    rows.forEach((row, i) => {
      add(`bus-in-${i}`, 'dispatch', poly([[laneL, busY(row)], [Math.max(...row.cards.map((c) => cx(c.box))), busY(row)]]));
      for (const c of row.cards) {
        add(`in-${c.id}`, 'card-in', poly([[cx(c.box), busY(row)], [cx(c.box), c.box.y]]), c.id);
        cardPaths[c.id] = poly([[sx, sy], [sx, y0], [laneL, y0], [laneL, busY(row)], [cx(c.box), busY(row)], [cx(c.box), c.box.y]]);
      }
    });
  }

  // Out of the cards, to the bottom row.
  if (target) {
    const tx = cx(target);
    if (rows.length === 1) {
      const xs = [tx, ...first.cards.map((c) => cx(c.box))];
      for (const c of first.cards) add(`out-${c.id}`, 'card-out', poly([[cx(c.box), bottom(c.box)], [cx(c.box), y1]]), c.id);
      add('bus-out-0', 'card-out', poly([[Math.min(...xs), y1], [Math.max(...xs), y1]]));
      add('out', 'card-out', poly([[tx, y1], [tx, target.y]]));
    } else {
      const outY = (row: Row) => row.bottom + BUS;
      rows.forEach((row, i) => {
        for (const c of row.cards) add(`out-${c.id}`, 'card-out', poly([[cx(c.box), bottom(c.box)], [cx(c.box), outY(row)]]), c.id);
        add(`bus-out-${i}`, 'card-out', poly([[Math.min(...row.cards.map((c) => cx(c.box))), outY(row)], [laneR, outY(row)]]));
      });
      add('out', 'card-out', poly([[laneR, outY(first)], [laneR, y1], [tx, y1], [tx, target.y]]));
    }
  }
  return { wires, proposal, asks, cards: cardPaths, stacked };
}

/** Points of a path as written by `flowWires` (M x,y then H / V / L), for tests and debugging. */
export function pathPoints(d: string): [number, number][] {
  const out: [number, number][] = [];
  let x = 0;
  let y = 0;
  for (const m of d.matchAll(/([MLHV])\s*(-?\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?/g)) {
    const [, cmd, a, c] = m;
    if (cmd === 'M' || cmd === 'L') {
      x = Number(a);
      y = Number(c);
    } else if (cmd === 'H') x = Number(a);
    else y = Number(a);
    out.push([x, y]);
  }
  return out;
}

/** Duration in seconds of a dot travelling `len` px (about 240 px/s, 1.2 s to 3.5 s). */
export const travelSeconds = (len: number): number => Math.min(3.5, Math.max(1.2, Math.round((len / 240) * 10) / 10));
