import { describe, expect, it } from 'vitest';
import { BUS, LANE, cardRows, flowWires, pathPoints, travelSeconds, type Box, type FlowBoxes } from './boardWires';

const box = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h });
const card = (id: string, x: number, y: number, w = 200, h = 150) => ({ id, box: box(x, y, w, h) });

/** The upper rows of a wide diagram (1000 px): proposal + inbox side by side, orchestrator ⇄ Jev, the dispatch strip. */
const TOP = {
  proposal: box(100, 0, 380, 100),
  inbox: box(520, 0, 380, 140),
  orchestrator: box(30, 170, 450, 120),
  asks: box(480, 170, 40, 120),
  jev: box(520, 170, 450, 120),
  dispatch: box(220, 320, 560, 30),
};

/** Does a segment run through the inside of a box (touching its edge is fine)? */
function crosses([x1, y1]: [number, number], [x2, y2]: [number, number], b: Box): boolean {
  const [lx, hx, ly, hy] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
  return lx < b.x + b.w - 0.5 && hx > b.x + 0.5 && ly < b.y + b.h - 0.5 && hy > b.y + 0.5;
}

function crossesAny(d: string, boxes: Box[]): boolean {
  const pts = pathPoints(d);
  return pts.slice(1).some((p, i) => boxes.some((b) => crosses(pts[i]!, p, b)));
}

const top = (b: Box): [number, number] => [Math.round(b.x + b.w / 2), Math.round(b.y)];
const end = (d: string) => pathPoints(d).at(-1);
const start = (d: string) => pathPoints(d)[0];

function check(input: FlowBoxes) {
  const w = flowWires(input);
  const cards = input.cards.map((c) => c.box);
  const others = [input.proposal, input.inbox, input.orchestrator, input.jev, input.dispatch, input.signoff, input.outbox].filter((b): b is Box => !!b);
  for (const wire of w.wires) expect(crossesAny(wire.d, [...cards, ...others]), `${wire.key} ${wire.d}`).toBe(false);
  return w;
}

describe('flowWires: rows above the cards (B-101)', () => {
  it('proposal → inbox side by side, inbox → orchestrator below the taller box, asks across, orchestrator → dispatch', () => {
    const w = check({ ...TOP, cards: [] });
    const by = Object.fromEntries(w.wires.map((x) => [x.key, x.d]));
    expect(by.proposal).toBe('M480,50 H520');
    expect(w.proposal?.d).toBe(by.proposal);
    // Across at the middle of the gap under the taller inbox (140 → 170).
    expect(by.approve).toBe('M710,140 V155 H255 V170');
    expect(by.asks).toBe('M480,230 H520');
    expect(w.asks).toEqual({ d: 'M480,230 H520', len: 40 });
    expect(by.dispatch).toBe('M255,290 V305 H500 V320');
  });
  it('stacked (narrow): every line is vertical, Jev is below the orchestrator', () => {
    const w = check({
      proposal: box(0, 0, 300, 100),
      inbox: box(0, 130, 300, 100),
      orchestrator: box(0, 260, 300, 100),
      asks: box(0, 360, 300, 30),
      jev: box(0, 390, 300, 100),
      dispatch: box(0, 520, 300, 40),
      cards: [],
    });
    const by = Object.fromEntries(w.wires.map((x) => [x.key, x.d]));
    expect(by).toEqual({ proposal: 'M150,100 V130', approve: 'M150,230 V260', asks: 'M150,360 V390', dispatch: 'M150,490 V520' });
  });
  it('no coordinator: no proposal line, the inbox still leads to the orchestrator', () => {
    const w = check({ ...TOP, proposal: null, inbox: box(310, 0, 380, 140), cards: [] });
    expect(w.proposal).toBeNull();
    expect(w.wires.map((x) => x.key)).toEqual(['approve', 'asks', 'dispatch']);
    expect(w.wires[0]!.d).toBe('M500,140 V155 H255 V170');
  });
});

describe('flowWires: dispatch strip → cards → bottom row (B-101)', () => {
  const sessions = box(0, 380, 1000, 150);
  const one = [card('a', 16, 380), card('b', 226, 380), card('c', 436, 380)];

  it('zero cards: no card line, nothing below the strip', () => {
    const w = check({ ...TOP, sessions, cards: [], signoff: box(300, 600, 380, 80) });
    expect(w.wires.some((x) => x.kind === 'card-in' || x.kind === 'card-out')).toBe(false);
    expect(w.cards).toEqual({});
  });

  it('one row, no heading: a bus straight under the strip, a drop on each card top, out through one bus to the sign-off', () => {
    const signoff = box(300, 560, 380, 80);
    const w = check({ ...TOP, sessions, cards: one, signoff, outbox: box(700, 560, 260, 80) });
    const ins = w.wires.filter((x) => x.kind === 'card-in');
    expect(ins.map((x) => [x.cardId, end(x.d)])).toEqual(one.map((c) => [c.id, top(c.box)]));
    // Bus at the middle of the gap strip (350) → cards (380), spanning the strip centre and the cards.
    expect(w.wires.find((x) => x.key === 'bus-in-0')?.d).toBe('M116,365 H536');
    expect(w.cards.a?.d).toBe('M500,350 V365 H116 V380');
    const outs = w.wires.filter((x) => x.kind === 'card-out' && x.cardId);
    expect(outs.map((x) => start(x.d))).toEqual(one.map((c) => [c.box.x + 100, 530]));
    expect(end(w.wires.find((x) => x.key === 'out')!.d)).toEqual(top(signoff));
    expect(w.stacked).toBe(false);
  });

  it('no coordinator: the cards lead to the Handoff outbox', () => {
    const outbox = box(370, 560, 260, 80);
    const w = check({ ...TOP, proposal: null, sessions, cards: one, outbox });
    expect(end(w.wires.find((x) => x.key === 'out')!.d)).toEqual(top(outbox));
  });

  it('wrapped rows: a lane on the left padding, a bus above each row, out through a lane just right of the cards', () => {
    const sec = box(0, 380, 1000, 330);
    const cards = [card('a', 16, 380), card('b', 226, 380), card('c', 436, 380), card('d', 646, 380), card('e', 16, 548), card('f', 226, 548)];
    const signoff = box(300, 760, 380, 80);
    const w = check({ ...TOP, sessions: sec, cards, signoff });
    expect(cardRows(cards).map((r) => r.cards.map((c) => c.id))).toEqual([['a', 'b', 'c', 'd'], ['e', 'f']]);
    for (const c of cards) {
      expect(end(w.cards[c.id]!.d)).toEqual(top(c.box));
      expect(end(w.wires.find((x) => x.key === `in-${c.id}`)!.d)).toEqual(top(c.box));
      expect(start(w.wires.find((x) => x.key === `out-${c.id}`)!.d)).toEqual([c.box.x + 100, c.box.y + 150]);
    }
    // The trunk turns into the left lane and runs down to the bus of the last row.
    expect(w.wires.find((x) => x.key === 'trunk')?.d).toBe(`M500,350 V365 H${LANE} V${548 - BUS}`);
    expect(w.wires.find((x) => x.key === 'bus-in-1')?.d).toBe(`M${LANE},${548 - BUS} H326`);
    // Rightmost card ends at 846: the lane runs at 846 + LANE, not at the far edge (1000) of the section.
    expect(w.wires.find((x) => x.key === 'bus-out-0')?.d).toBe(`M116,${530 + BUS} H${846 + LANE}`);
    expect(w.wires.find((x) => x.key === 'out')?.d).toBe(`M${846 + LANE},${530 + BUS} V735 H490 V760`);
    // Never beyond the section's padding.
    const full = flowWires({ ...TOP, sessions: sec, cards: [...cards, card('g', 856, 380, 140)], signoff });
    expect(full.wires.find((x) => x.key === 'out')?.d.startsWith(`M${1000 - LANE},`)).toBe(true);
  });

  it('two groups with headings: every card of both groups is reached, no line crosses a heading', () => {
    const sec = box(0, 380, 1000, 420);
    const head1 = box(16, 380, 600, 24);
    const head2 = box(16, 600, 600, 24);
    const cards = [card('a', 16, 414), card('b', 226, 414), card('o', 16, 634)];
    const outbox = box(700, 850, 260, 80);
    const w = check({ ...TOP, sessions: sec, cards, titled: true, titles: [head1, head2], signoff: box(300, 850, 380, 80), outbox });
    // The second heading reaches further right than the cards: the right lane passes it on its right.
    expect(w.wires.find((x) => x.key === 'out')?.d.startsWith(`M${616 + LANE},`)).toBe(true);
    for (const c of cards) expect(end(w.cards[c.id]!.d)).toEqual(top(c.box));
    for (const x of w.wires) expect(crossesAny(x.d, [head1, head2]), x.key).toBe(false);
    // One row with a heading still goes through the lane.
    const single = check({ ...TOP, sessions: box(0, 380, 1000, 184), cards: [card('a', 16, 414)], titled: true });
    expect(single.wires.find((x) => x.key === 'trunk')?.d).toBe(`M500,350 V365 H${LANE} V${414 - BUS}`);
    expect(single.wires.some((x) => x.kind === 'card-out')).toBe(false);
  });

  it('stacked full-width cards (phone): one rail with a tick into each card, on to the bottom target', () => {
    const sec = box(0, 300, 360, 520);
    const cards = [card('a', 14, 334, 346, 150), card('b', 14, 494, 346, 150), card('c', 14, 680, 346, 140)];
    const outbox = box(0, 870, 360, 80);
    const w = check({ dispatch: box(0, 250, 360, 30), sessions: sec, cards, titled: true, outbox });
    expect(w.stacked).toBe(true);
    for (const c of cards) {
      expect(end(w.cards[c.id]!.d)).toEqual([14, c.box.y + 18]);
      expect(w.wires.find((x) => x.key === `in-${c.id}`)?.d).toBe(`M${LANE},${c.box.y + 18} H14`);
    }
    expect(w.wires.find((x) => x.key === 'out')?.d).toBe(`M${LANE},698 V845 H180 V870`);
  });

  it('travel time follows the length', () => {
    expect([100, 480, 2000].map(travelSeconds)).toEqual([1.2, 2, 3.5]);
  });
});
