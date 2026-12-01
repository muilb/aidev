/**
 * Every prompt the orchestrator sends starts with a one-line phase marker,
 * e.g. `<!-- aidev:phase=implement iteration=2 -->`. Real agents ignore it;
 * FakeProvider uses it to pick scripted turns per phase, and it makes prompts
 * in the audit log self-describing.
 */

export type AgentPhase = 'plan' | 'implement' | 'review';

const MARKER_RE = /^<!-- aidev:phase=(plan|implement|review) iteration=(\d+) -->/;

export function phaseMarker(phase: AgentPhase, iteration: number): string {
  return `<!-- aidev:phase=${phase} iteration=${iteration} -->`;
}

export function parsePhaseMarker(prompt: string): { phase: AgentPhase; iteration: number } | undefined {
  const m = MARKER_RE.exec(prompt);
  if (!m) return undefined;
  return { phase: m[1] as AgentPhase, iteration: Number(m[2]) };
}
