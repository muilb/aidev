import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { AgentEvent, AgentProvider, AgentRunInput } from './types.js';
import { parsePhaseMarker, type AgentPhase } from './phase.js';
import { formatAgentError } from './errors.js';

/**
 * One scripted agent turn. Emission order:
 *   events… → file_change per written file → usage → done | error
 * Each emitted event is preceded by `delayMs` (or the provider default).
 */
export interface FakeTurn {
  /** Emitted first, in order (message / tool_call / … — do not put `done` here). */
  events?: AgentEvent[];
  /** Files to write, relative to `cwd` (must stay inside it). Each produces a `file_change` event. */
  files?: Record<string, string>;
  /** Emitted as a `usage` event before `done`. */
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; contextTokens?: number };
  /** `done.finalText` (default ''). For the reviewer this is the review JSON. */
  finalText?: string;
  /** `done.sessionId`; defaults to the input sessionId or `fake-session-<n>`. */
  sessionId?: string;
  /** End with `{type:'error', message}` instead of `done` (e.g. quota exhausted). */
  error?: string;
  /** Never finish; only an abort ends the turn (for stop / timeout tests). */
  hang?: boolean;
  /** Delay in ms before each emitted event; overrides the provider default. */
  delayMs?: number;
}

export interface FakeCall {
  /** 0-based index of this call on the provider. */
  index: number;
  /** From the prompt's phase marker, if present. */
  phase?: AgentPhase;
  iteration?: number;
  /** 0-based index of this call within its phase. */
  phaseIndex: number;
  cwd: string;
  prompt: string;
  sessionId?: string;
  model?: string;
  effort?: string;
  /** `AgentRunInput.writeScopes` / `bash` as passed (B-035). */
  writeScopes?: string[][];
  bash?: boolean;
}

export type FakeScriptFn = (call: FakeCall) => FakeTurn | Promise<FakeTurn>;

export interface FakeProviderOptions {
  id?: AgentProvider['id'];
  /**
   * Turns per phase. An array is consumed one turn per call; the last turn repeats once exhausted.
   * Used when the prompt has a phase marker for which a script exists.
   */
  phases?: Partial<Record<AgentPhase, FakeTurn | FakeTurn[] | FakeScriptFn>>;
  /**
   * Fallback (array: per call, last repeats) or full control (function: called for every call,
   * takes precedence over `phases`).
   */
  script?: FakeTurn[] | FakeScriptFn;
  /** Default delay before each emitted event (ms). Default 0. */
  delayMs?: number;
  /**
   * Models this fake "has no access to" (B-009, AIDEV_FAKE_UNAVAILABLE). A turn whose `input.model` is in
   * the list emits only an `error` (classified `model:`, D-97) and nothing else.
   */
  unavailableModels?: string[];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal.aborted) return rej(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      rej(signal.reason);
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      res();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function pick<T>(list: T[], index: number): T | undefined {
  return list.length ? list[Math.min(index, list.length - 1)] : undefined;
}

/**
 * Deterministic, scripted AgentProvider for tests and the UI e2e run (SPEC §3, D-14).
 * Records every call in `calls`.
 */
export class FakeProvider implements AgentProvider {
  readonly id: AgentProvider['id'];
  readonly calls: FakeCall[] = [];
  private readonly phaseCounts = new Map<string, number>();
  private sessionCounter = 0;

  constructor(private readonly options: FakeProviderOptions = {}) {
    this.id = options.id ?? 'fake';
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const marker = parsePhaseMarker(input.prompt);
    const phaseKey = marker?.phase ?? '';
    const phaseIndex = this.phaseCounts.get(phaseKey) ?? 0;
    this.phaseCounts.set(phaseKey, phaseIndex + 1);
    const call: FakeCall = {
      index: this.calls.length,
      phase: marker?.phase,
      iteration: marker?.iteration,
      phaseIndex,
      cwd: input.cwd,
      prompt: input.prompt,
      sessionId: input.sessionId,
      model: input.model,
      effort: input.effort,
      ...(input.writeScopes ? { writeScopes: input.writeScopes } : {}),
      ...(input.bash !== undefined ? { bash: input.bash } : {}),
    };
    this.calls.push(call);

    if (input.model !== undefined && this.options.unavailableModels?.includes(input.model)) {
      yield { type: 'error', message: formatAgentError(`codex: Project \`proj_FAKE\` does not have access to model \`${input.model}\``) };
      return;
    }

    const turn = await this.resolveTurn(call);
    // Validate every path before emitting anything, so a bad script never half-writes.
    const root = resolve(input.cwd);
    const files = Object.entries(turn.files ?? {}).map(([rel, content]) => {
      const abs = resolve(root, rel);
      const r = relative(root, abs);
      if (r === '' || r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) {
        throw new Error(`FakeProvider: path escapes cwd: ${rel}`);
      }
      return { rel, abs, content };
    });
    const delay = turn.delayMs ?? this.options.delayMs ?? 0;
    const { signal } = input;
    const step = async () => {
      if (delay > 0) await sleep(delay, signal);
      if (signal.aborted) throw signal.reason;
    };

    try {
      for (const e of turn.events ?? []) {
        await step();
        yield e;
      }
      for (const { rel, abs, content } of files) {
        await step();
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content);
        yield { type: 'file_change', path: rel };
      }
      if (turn.hang) {
        await new Promise<never>((_, rej) => {
          if (signal.aborted) return rej(signal.reason);
          signal.addEventListener('abort', () => rej(signal.reason), { once: true });
        });
      }
      if (turn.usage) {
        await step();
        yield { type: 'usage', ...turn.usage };
      }
      await step();
      if (turn.error !== undefined) {
        yield { type: 'error', message: turn.error };
        return;
      }
      const sessionId = turn.sessionId ?? input.sessionId ?? `fake-session-${++this.sessionCounter}`;
      yield { type: 'done', sessionId, finalText: turn.finalText ?? '' };
    } catch (err) {
      if (signal.aborted) {
        yield { type: 'error', message: 'aborted' };
        return;
      }
      throw err;
    }
  }

  private async resolveTurn(call: FakeCall): Promise<FakeTurn> {
    const { script, phases } = this.options;
    // B-102: a question at an approval gets a scripted answer unless the test scripts the `ask` phase itself.
    if (call.phase === 'ask' && phases?.ask === undefined) return fakeAnswer(call);
    if (typeof script === 'function') return script(call);
    if (call.phase && phases?.[call.phase] !== undefined) {
      const p = phases[call.phase]!;
      if (typeof p === 'function') return p(call);
      return (Array.isArray(p) ? pick(p, call.phaseIndex) : p) ?? {};
    }
    if (Array.isArray(script)) return pick(script, call.index) ?? {};
    return { finalText: 'ok' };
  }
}

/** B-102: the fake agent's answer to a question (phase `ask`): it repeats the question, writes nothing. */
export function fakeAnswer(call: Pick<FakeCall, 'prompt'>): FakeTurn {
  const question = call.prompt.split('## Question\n')[1]?.trim() ?? '';
  return { usage: { inputTokens: 80, outputTokens: 30, cacheReadTokens: 64, cacheWriteTokens: 8 }, finalText: `(fake agent) You asked: "${question}". Nothing was changed; the plan and the approval are as they were.` };
}

/** Build a review JSON string (SPEC §4 schema) for scripting the reviewer. */
export function reviewJson(
  verdict: 'pass' | 'fail',
  findings: { id?: string; file?: string; line?: number; severity: 'critical' | 'major' | 'minor'; message: string }[] = [],
): string {
  return JSON.stringify({
    verdict,
    findings: findings.map((f, i) => ({ id: f.id ?? `F${i + 1}`, file: f.file ?? '', line: f.line ?? 0, severity: f.severity, message: f.message })),
  });
}

/** B-064: an epic containing this marker makes the fake coordinator reply with invalid proposals (and again on the retry). */
export const FAKE_INVALID_PROPOSALS = '[fake:invalid-proposals]';

/** Build a coordinator reply (`{proposals: [...]}`, B-064). */
export function coordinateJson(proposals: { kind: string; payload: unknown; rationale?: string }[]): string {
  return JSON.stringify({ proposals });
}

/**
 * B-064: the fake coordinator. Turn 1 proposes two `split`s (an API part with a UI part after it; a docs part); later turns
 * propose nothing, except after a revision the user asked for (one new `split`). With FAKE_INVALID_PROPOSALS in the epic every reply (the retry too) is invalid. Writes nothing.
 */
export function fakeCoordinator(): FakeScriptFn {
  let invalid = false;
  return (call) => {
    if (call.prompt.includes(FAKE_INVALID_PROPOSALS)) invalid = true;
    const usage = { inputTokens: 200, outputTokens: 60 };
    if (invalid) return { usage, finalText: coordinateJson([{ kind: 'split', payload: { tasks: [{ key: 'a', description: 'x', dependsOn: ['missing'] }] } }]) };
    // B-102 (D-175): the user sent a proposal back with a change: propose again (three parts, the change as the rationale).
    const revise = /## Changes the user asked for\n[^\n]*\n- proposal \d+: ([^\n]*)/.exec(call.prompt);
    if (revise) {
      return {
        usage,
        finalText: coordinateJson([
          {
            kind: 'split',
            payload: {
              tasks: [
                { key: 'api', description: 'Add the API endpoint of the epic' },
                { key: 'ui-core', description: 'Add the UI for the new endpoint: list and add', dependsOn: ['api'] },
                { key: 'ui-filter', description: 'Add the UI filter', dependsOn: ['ui-core'] },
              ],
            },
            rationale: `Revised as asked: ${revise[1]}`,
          },
        ]),
      };
    }
    if ((call.iteration ?? 1) > 1) return { usage, finalText: coordinateJson([]) };
    return {
      events: [{ type: 'message', text: 'Reading the repository and the epic…' }],
      usage,
      finalText: coordinateJson([
        {
          kind: 'split',
          payload: { tasks: [{ key: 'api', description: 'Add the API endpoint of the epic' }, { key: 'ui', description: 'Add the UI for the new endpoint', dependsOn: ['api'] }] },
          rationale: 'The UI needs the endpoint first.',
        },
        { kind: 'split', payload: { tasks: [{ key: 'docs', description: 'Document the new feature' }] }, rationale: 'Docs can go in parallel.' },
      ]),
    };
  };
}

export interface FakeScenarioOptions {
  /** Per-event delay so a UI can watch the stream (ms). Default 0. */
  delayMs?: number;
  /** Write files into cwd during IMPLEMENTING (default true). */
  writeFiles?: boolean;
}

export type FakeScenarioName = 'pass' | 'fix-then-pass' | 'bugfix' | 'bugfix-retry';

/** Test written by the `bugfix` scenarios (CommonJS so it runs under `node --test` whatever the repo's module type). */
const BUGFIX_TEST_FILE = 'test/greeting.test.cjs';
const bugfixTest = (failing: boolean): string =>
  failing
    ? [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "test('src/greeting.txt says hello', () => {",
        "  assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'src', 'greeting.txt'), 'utf8'), 'hello\\n');",
        '});',
        '',
      ].join('\n')
    : ["const test = require('node:test');", "test('placeholder that does not reproduce anything', () => {});", ''].join('\n');

/** `bugfix` flow turns (B-053): repro writes a failing test (`retry`: a passing one first), fix writes the file it checks. */
function bugfixScenario(retry: boolean, opts: FakeScenarioOptions): FakeProviderOptions {
  const writeFiles = opts.writeFiles ?? true;
  let repro = 0;
  const coordinate = fakeCoordinator();
  const script: FakeScriptFn = (call): FakeTurn | Promise<FakeTurn> => {
    if (call.phase === 'coordinate') return coordinate(call);
    if (call.phase === 'review') return { usage: { inputTokens: 500, outputTokens: 20 }, finalText: reviewJson('pass') };
    if (call.phase === 'plan') return { usage: { inputTokens: 120, outputTokens: 40 }, finalText: '1. Reproduce\n2. Fix' };
    if (call.prompt.includes('## Reproduce the bug')) {
      repro++;
      const failing = !retry || repro > 1;
      return {
        events: [
          { type: 'message', text: `Writing a ${failing ? 'failing' : 'passing (wrong)'} reproduction test (try ${repro})…` },
          { type: 'tool_call', name: 'Write', input: { file_path: BUGFIX_TEST_FILE } },
        ],
        files: writeFiles ? { [BUGFIX_TEST_FILE]: bugfixTest(failing) } : undefined,
        usage: { inputTokens: 300, outputTokens: 120, cacheReadTokens: 240, cacheWriteTokens: 30 },
        finalText: `Reproduction test written (try ${repro}).`,
      };
    }
    // B-108: a plain `implement` step of a custom flow next to repro/fix (it has its own instructions, e.g. "update the docs").
    if (call.prompt.includes('## Step instructions') && !call.prompt.includes('## Fix the bug')) {
      return {
        events: [
          { type: 'message', text: 'Updating the docs…' },
          { type: 'tool_call', name: 'Write', input: { file_path: 'docs/greeting.md' } },
        ],
        files: writeFiles ? { 'docs/greeting.md': '# Greeting\n\n`src/greeting.txt` says hello.\n' } : undefined,
        usage: { inputTokens: 200, outputTokens: 60, cacheReadTokens: 160, cacheWriteTokens: 20 },
        finalText: 'Docs updated.',
      };
    }
    return {
      events: [
        { type: 'message', text: 'Fixing the bug…' },
        { type: 'tool_call', name: 'Write', input: { file_path: 'src/greeting.txt' } },
      ],
      files: writeFiles ? { 'src/greeting.txt': 'hello\n' } : undefined,
      usage: { inputTokens: 300, outputTokens: 150, cacheReadTokens: 240, cacheWriteTokens: 30 },
      finalText: 'Bug fixed.',
    };
  };
  return { delayMs: opts.delayMs, script };
}

/**
 * Ready-made whole-task scripts for one FakeProvider used as both implementer and reviewer:
 *  - 'pass':           plan → implement (writes a file) → review pass
 *  - 'fix-then-pass':  review fails with a major finding once, the fix round passes
 *  - 'bugfix':         for the `bugfix` flow: repro adds a failing test (test/greeting.test.cjs), fix writes
 *                      src/greeting.txt so it passes, review pass
 *  - 'bugfix-retry':   like 'bugfix', but the first repro test passes (not a reproduction): must-fail sends the task
 *                      back to repro
 * Every scenario answers the `coordinate` phase with `fakeCoordinator()` (B-064).
 */
export function fakeScenario(name: FakeScenarioName, opts: FakeScenarioOptions = {}): FakeProviderOptions {
  if (name === 'bugfix' || name === 'bugfix-retry') return bugfixScenario(name === 'bugfix-retry', opts);
  const writeFiles = opts.writeFiles ?? true;
  const plan: FakeTurn = {
    events: [{ type: 'message', text: 'Reading the repository…' }],
    usage: { inputTokens: 120, outputTokens: 40 },
    finalText: '1. Add src/hello.txt\n2. Done',
  };
  const implement = (n: number, content: string): FakeTurn => ({
    events: [
      { type: 'message', text: `Implementing (round ${n})…` },
      { type: 'tool_call', name: 'Write', input: { file_path: 'src/hello.txt' } },
    ],
    files: writeFiles ? { 'src/hello.txt': content } : undefined,
    usage: { inputTokens: 300, outputTokens: 150, cacheReadTokens: 240, cacheWriteTokens: 30 },
    finalText: `Round ${n} done.`,
  });
  const reviewPass: FakeTurn = { usage: { inputTokens: 500, outputTokens: 20 }, finalText: reviewJson('pass') };
  if (name === 'pass') {
    return { delayMs: opts.delayMs, phases: { plan, implement: implement(1, 'hello\n'), review: reviewPass, coordinate: fakeCoordinator() } };
  }
  return {
    delayMs: opts.delayMs,
    phases: {
      plan,
      coordinate: fakeCoordinator(),
      implement: [implement(1, 'helo\n'), implement(2, 'hello\n')],
      review: [
        {
          usage: { inputTokens: 500, outputTokens: 60 },
          finalText: reviewJson('fail', [{ file: 'src/hello.txt', line: 1, severity: 'major', message: 'Typo: "helo"' }]),
        },
        reviewPass,
      ],
    },
  };
}
