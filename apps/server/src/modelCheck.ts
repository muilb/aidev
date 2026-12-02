/**
 * Model access check (B-010, Q6). Only runs when the user asks (never periodically): each run is a real
 * (tiny) agent turn that costs quota. Models are checked one after another, each with a short timeout,
 * in an empty temp directory, with the provider's read-only phase (`plan`); Claude also gets no tools at all.
 * The outcome is classified with `classifyAgentError` and cached in memory for 10 minutes.
 */
import { classifyAgentError, phaseMarker, type AgentProvider } from '@aidev/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelRef, ModelStatus } from './models.js';

export const MODEL_CHECK_TTL_MS = 10 * 60 * 1000;
export const MODEL_CHECK_TIMEOUT_MS = 60 * 1000;
const ERROR_MAX = 300;
const CHECK_PROMPT = `${phaseMarker('plan', 1)}\nReply with the single word: ok`;

export interface ModelCheckResult extends ModelRef {
  status: ModelStatus;
  checkedAt: string | null;
  error: string | null;
}

export interface ModelCheckerOptions {
  /** The provider used for a check turn (read-only, no tools). */
  provider: (providerId: string) => AgentProvider;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
}

const keyOf = (m: ModelRef) => `${m.provider}\u0000${m.model}`;

function trim(s: string): string {
  const t = s.trim();
  return t.length > ERROR_MAX ? `${t.slice(0, ERROR_MAX)}…` : t;
}

export class ModelChecker {
  private readonly cache = new Map<string, { status: ModelStatus; at: number; error: string | null }>();
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly timeout: number;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: ModelCheckerOptions) {
    this.now = opts.now ?? Date.now;
    this.ttl = opts.ttlMs ?? MODEL_CHECK_TTL_MS;
    this.timeout = opts.timeoutMs ?? MODEL_CHECK_TIMEOUT_MS;
  }

  /** The cached outcome; an entry older than the TTL counts as `unchecked`. */
  get(ref: ModelRef): ModelCheckResult {
    const e = this.cache.get(keyOf(ref));
    if (!e || this.now() - e.at >= this.ttl) return { ...ref, status: 'unchecked', checkedAt: null, error: null };
    return { ...ref, status: e.status, checkedAt: new Date(e.at).toISOString(), error: e.error };
  }

  /** Checks the models one at a time (also across concurrent calls) and returns their fresh results. */
  check(refs: readonly ModelRef[]): Promise<ModelCheckResult[]> {
    const run = this.tail.then(async () => {
      const out: ModelCheckResult[] = [];
      for (const ref of refs) out.push(await this.checkOne(ref));
      return out;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async checkOne(ref: ModelRef): Promise<ModelCheckResult> {
    const { status, error } = await this.runTurn(ref);
    this.cache.set(keyOf(ref), { status, at: this.now(), error });
    return this.get(ref);
  }

  private async runTurn(ref: ModelRef): Promise<{ status: ModelStatus; error: string | null }> {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, this.timeout);
    const timeoutMsg = () => `timeout after ${Math.round(this.timeout / 1000)}s`;
    let cwd: string | undefined;
    try {
      cwd = await mkdtemp(join(tmpdir(), 'aidev-modelcheck-'));
      const provider = this.opts.provider(ref.provider);
      for await (const ev of provider.run({ cwd, prompt: CHECK_PROMPT, signal: ctl.signal, model: ref.model })) {
        if (ev.type === 'done') return { status: 'available', error: null };
        if (ev.type === 'error') {
          if (timedOut) break;
          // Only a model error means "unavailable"; quota/auth/other say nothing about the model (Q6).
          const status: ModelStatus = classifyAgentError(ev.message) === 'model' ? 'unavailable' : 'unchecked';
          return { status, error: trim(ev.message) };
        }
      }
      return { status: 'unchecked', error: timedOut ? timeoutMsg() : 'the check turn ended without a result' };
    } catch (e) {
      return { status: 'unchecked', error: timedOut ? timeoutMsg() : trim(e instanceof Error ? e.message : String(e)) };
    } finally {
      clearTimeout(timer);
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
