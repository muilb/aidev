import type { Finding } from '../types.js';
import { FallbackDecider } from './fallbackDecider.js';
import { buildJevRequest, parseJevResponse, type JevAnswer, type JevQuestion } from './jevAdapter.js';
import type { Decider, FindingResolution, FindingSameness, FlowChoice, FlowOption, SkillChoice, SkillOption } from './types.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface JevDeciderOptions {
  apiKey: string;
  /** Required: there is no default host, so the key is never sent to a guessed URL. */
  url: string;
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

/** Jev is used at exactly two points; any error/timeout/abort/low confidence → fallback. */
export class JevDecider implements Decider {
  readonly id = 'jev' as const;
  readonly #apiKey: string;
  readonly #url: string;
  readonly #doFetch: FetchLike;
  readonly #threshold: number;
  readonly #timeoutMs: number;
  readonly #random: () => number;
  readonly #fallback: Decider;

  constructor(opts: JevDeciderOptions) {
    this.#apiKey = opts.apiKey;
    this.#url = opts.url;
    this.#doFetch = opts.fetch ?? ((u, init) => fetch(u, init));
    this.#threshold = opts.threshold ?? 0.8;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#random = opts.random ?? Math.random;
    this.#fallback = opts.fallback ?? new FallbackDecider();
  }

  async chooseSkill(input: { taskDescription: string; options: SkillOption[]; signal?: AbortSignal }): Promise<SkillChoice> {
    try {
      const shuffled = shuffle(input.options, this.#random);
      const ids = shuffled.map((o, i) => ({ id: `opt${i + 1}`, option: o }));
      const question =
        `Which skill is the best fit for the following software task? Answer with the id of exactly one option.\n\n` +
        `Task:\n${input.taskDescription}`;
      const res = await this.#ask(
        { kind: 'choice', question, options: ids.map(({ id, option }) => ({ id, text: `${option.name}: ${option.description}` })) },
        signalOf(input),
      );
      const picked = res && res.confidence >= this.#threshold ? ids.find((x) => x.id === res.answer) : undefined;
      if (res && picked) return { skill: picked.option.name, confidence: res.confidence, source: 'jev' };
    } catch {
      /* fall through */
    }
    return this.#fallback.chooseSkill(input);
  }

  async chooseFlow(input: { taskDescription: string; options: FlowOption[]; defaultFlow?: string; signal?: AbortSignal }): Promise<FlowChoice> {
    // Nothing to choose between: no Jev call.
    if (input.options.length >= 2) {
      try {
        const shuffled = shuffle(input.options, this.#random);
        const ids = shuffled.map((o, i) => ({ id: `opt${i + 1}`, option: o }));
        const question =
          `Which workflow (flow) is the best fit for the following software task? Answer with the id of exactly one option.\n\n` +
          `Task:\n${input.taskDescription}`;
        const res = await this.#ask(
          { kind: 'choice', question, options: ids.map(({ id, option }) => ({ id, text: `${option.name}: ${option.description}` })) },
          signalOf(input),
        );
        const picked = res && res.confidence >= this.#threshold ? ids.find((x) => x.id === res.answer) : undefined;
        if (res && picked) return { flow: picked.option.name, confidence: res.confidence, source: 'jev' };
      } catch {
        /* fall through */
      }
    }
    return this.#fallback.chooseFlow(input);
  }

  async isFindingResolved(input: { taskDescription: string; finding: Finding; diff: string; signal?: AbortSignal }): Promise<FindingResolution> {
    try {
      const f = input.finding;
      const diff = selectDiff(input.diff, f.file);
      if (diff !== undefined) {
        const question =
          `A code reviewer reported the finding below. Does the diff address it? Answer "yes" or "no".\n\n` +
          `Task: ${input.taskDescription}\n` +
          `Finding (${f.severity}) at ${f.file || 'unknown file'}:${f.line}: ${f.message}\n\n` +
          `Diff:\n${diff}`;
        const res = await this.#ask({ kind: 'yes_no', question }, signalOf(input));
        const answer = res?.answer.trim().toLowerCase();
        if (res && res.confidence >= this.#threshold && (answer === 'yes' || answer === 'no')) {
          return { resolved: answer === 'yes', confidence: res.confidence, source: 'jev' };
        }
      }
    } catch {
      /* fall through */
    }
    return this.#fallback.isFindingResolved(input);
  }

  /** B-068: yes/no "same problem?"; below the threshold (or any error) the fallback keeps both. */
  async isSameFinding(input: { taskDescription: string; a: Finding; b: Finding; signal?: AbortSignal }): Promise<FindingSameness> {
    try {
      const show = (f: Finding) => `(${f.severity}) at ${f.file || 'unknown file'}:${f.line}: ${f.message}`;
      const question =
        `Two code reviewers reported the findings below on the same change. Do they describe the same problem? Answer "yes" or "no".\n\n` +
        `Task: ${input.taskDescription}\n` +
        `Finding A ${show(input.a)}\n` +
        `Finding B ${show(input.b)}`;
      const res = await this.#ask({ kind: 'yes_no', question }, signalOf(input));
      const answer = res?.answer.trim().toLowerCase();
      if (res && res.confidence >= this.#threshold && (answer === 'yes' || answer === 'no')) {
        return { same: answer === 'yes', confidence: res.confidence, source: 'jev' };
      }
    } catch {
      /* fall through */
    }
    return this.#fallback.isSameFinding(input);
  }

  /** Fetch raced against the timeout and the caller's signal, so a fetch that ignores its signal cannot hang. */
  async #ask(q: JevQuestion, external?: AbortSignal): Promise<JevAnswer | undefined> {
    if (external?.aborted) throw new Error('aborted');
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error('timeout'));
      }, this.#timeoutMs);
      onAbort = () => {
        ctrl.abort();
        reject(new Error('aborted'));
      };
      external?.addEventListener('abort', onAbort, { once: true });
    });
    stop.catch(() => undefined);
    try {
      const work = (async () => {
        const res = await this.#doFetch(this.#url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#apiKey}` },
          body: JSON.stringify(buildJevRequest(q)),
          signal: ctrl.signal,
        });
        if (!res.ok) return undefined;
        return parseJevResponse(await res.json());
      })();
      work.catch(() => undefined);
      return await Promise.race([work, stop]);
    } finally {
      clearTimeout(timer);
      if (onAbort) external?.removeEventListener('abort', onAbort);
    }
  }
}

function signalOf(input: object): AbortSignal | undefined {
  return (input as { signal?: AbortSignal }).signal;
}

/**
 * Hunks of `file` first, then the rest, truncated. Returns undefined when `file` is set but absent
 * from the diff (Jev cannot judge what it cannot see).
 */
export function selectDiff(diff: string, file: string): string | undefined {
  const chunks = diff.split(/^(?=diff --git )/m).filter((c) => c.length > 0);
  let ordered = chunks;
  if (file) {
    const header = (c: string) => c.slice(0, c.indexOf('\n') === -1 ? undefined : c.indexOf('\n'));
    const mine = chunks.filter((c) => {
      const h = header(c);
      return h.endsWith(` a/${file} b/${file}`) || h.endsWith(` b/${file}`) || h.includes(` a/${file} `);
    });
    if (mine.length === 0) return undefined;
    ordered = [...mine, ...chunks.filter((c) => !mine.includes(c))];
  }
  const text = ordered.join('');
  return text.length > MAX_DIFF_CHARS ? `${text.slice(0, MAX_DIFF_CHARS)}\n[diff truncated]` : text;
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
