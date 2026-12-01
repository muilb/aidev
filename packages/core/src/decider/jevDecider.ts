import type { Finding } from '../types.js';
import { FallbackDecider } from './fallbackDecider.js';
import { buildJevRequest, DEFAULT_JEV_URL, parseJevResponse, type JevAnswer, type JevQuestion } from './jevAdapter.js';
import type { Decider, FindingResolution, SkillChoice, SkillOption } from './types.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface JevDeciderOptions {
  apiKey: string;
  url?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetch?: FetchLike;
  /** Below this confidence the fallback decides. Default 0.8 (SPEC §6). */
  threshold?: number;
  timeoutMs?: number;
  /** Returns [0,1); injectable for deterministic shuffle. */
  random?: () => number;
  fallback?: Decider;
}

const MAX_DIFF_CHARS = 8000;

/** Jev is used at exactly two points; any error/timeout/low confidence → fallback. */
export class JevDecider implements Decider {
  readonly id = 'jev' as const;
  private readonly url: string;
  private readonly doFetch: FetchLike;
  private readonly threshold: number;
  private readonly timeoutMs: number;
  private readonly random: () => number;
  private readonly fallback: Decider;

  constructor(private readonly opts: JevDeciderOptions) {
    this.url = opts.url ?? DEFAULT_JEV_URL;
    this.doFetch = opts.fetch ?? ((u, init) => fetch(u, init));
    this.threshold = opts.threshold ?? 0.8;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.random = opts.random ?? Math.random;
    this.fallback = opts.fallback ?? new FallbackDecider();
  }

  async chooseSkill(input: { taskDescription: string; options: SkillOption[] }): Promise<SkillChoice> {
    try {
      const shuffled = shuffle(input.options, this.random);
      const ids = shuffled.map((o, i) => ({ id: `opt${i + 1}`, option: o }));
      const question =
        `Which skill is the best fit for the following software task? Answer with the id of exactly one option.\n\n` +
        `Task:\n${input.taskDescription}`;
      const res = await this.ask({
        kind: 'choice',
        question,
        options: ids.map(({ id, option }) => ({ id, text: `${option.name}: ${option.description}` })),
      });
      const picked = res && res.confidence >= this.threshold ? ids.find((x) => x.id === res.answer) : undefined;
      if (res && picked) return { skill: picked.option.name, confidence: res.confidence, source: 'jev' };
    } catch {
      /* fall through */
    }
    return this.fallback.chooseSkill(input);
  }

  async isFindingResolved(input: { taskDescription: string; finding: Finding; diff: string }): Promise<FindingResolution> {
    try {
      const f = input.finding;
      const diff = input.diff.length > MAX_DIFF_CHARS ? `${input.diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated]` : input.diff;
      const question =
        `A code reviewer reported the finding below. Does the diff address it? Answer "yes" or "no".\n\n` +
        `Task: ${input.taskDescription}\n` +
        `Finding (${f.severity}) at ${f.file || 'unknown file'}:${f.line}: ${f.message}\n\n` +
        `Diff:\n${diff}`;
      const res = await this.ask({ kind: 'yes_no', question });
      const answer = res?.answer.trim().toLowerCase();
      if (res && res.confidence >= this.threshold && (answer === 'yes' || answer === 'no')) {
        return { resolved: answer === 'yes', confidence: res.confidence, source: 'jev' };
      }
    } catch {
      /* fall through */
    }
    return this.fallback.isFindingResolved(input);
  }

  private async ask(q: JevQuestion): Promise<JevAnswer | undefined> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.doFetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify(buildJevRequest(q)),
        signal: ctrl.signal,
      });
      if (!res.ok) return undefined;
      return parseJevResponse(await res.json());
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Fisher-Yates on a copy. */
export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(random() * (i + 1)));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
