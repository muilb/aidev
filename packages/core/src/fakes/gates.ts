import type { Finding } from '../types.js';
import type {
  GateInitInput,
  GateLoopSettings,
  GateResult,
  GateRunner,
  GateSession,
  GateStage,
  GateStageInput,
} from '../gates/types.js';

export function gatePass(gate: string, summary = 'ok'): GateResult {
  return { gate, status: 'pass', summary, findings: [] };
}

export function gateFail(gate: string, findings: Partial<Finding>[] | string): GateResult {
  const list: Finding[] =
    typeof findings === 'string'
      ? [{ file: '', line: 0, severity: 'major', message: findings }]
      : findings.map((f) => ({ file: f.file ?? '', line: f.line ?? 0, severity: f.severity ?? 'major', message: f.message ?? 'failed' }));
  return { gate, status: 'fail', summary: `${list.length} finding(s)`, findings: list };
}

export function gateEnvError(gate: string, summary = 'environment error'): GateResult {
  return { gate, status: 'env_error', summary, findings: [] };
}

export type FakeGateStageScript =
  | GateResult[][]
  | ((input: GateStageInput, callIndex: number) => GateResult[] | Promise<GateResult[]>);

export interface FakeGateRunnerOptions {
  /** Per-stage results. Arrays are consumed one entry per call; the last entry repeats. */
  stages?: Partial<Record<GateStage, FakeGateStageScript>>;
  loop?: GateLoopSettings;
  /** Thresholds for the default g3 behaviour. Default 0 / 0. */
  verdict?: { maxCritical: number; maxMajor: number };
}

/**
 * In-memory GateRunner. Defaults when a stage is not scripted:
 *  - plan: pass iff the plan is non-empty
 *  - g3:   counts review findings by severity vs `verdict` thresholds (like the real G3)
 *  - g1, g2, g4: pass
 */
export class FakeGateRunner implements GateRunner {
  readonly calls: { stage: GateStage; input: GateStageInput }[] = [];
  readonly inits: GateInitInput[] = [];
  /** Number of sessions disposed. */
  disposed = 0;
  private readonly counts = new Map<GateStage, number>();

  constructor(private readonly options: FakeGateRunnerOptions = {}) {}

  async init(input: GateInitInput): Promise<GateSession> {
    this.inits.push(input);
    return {
      loop: this.options.loop ?? {},
      run: (stage, stageInput) => this.run(stage, stageInput),
      dispose: () => {
        this.disposed++;
      },
    };
  }

  private async run(stage: GateStage, input: GateStageInput): Promise<GateResult[]> {
    this.calls.push({ stage, input });
    const n = this.counts.get(stage) ?? 0;
    this.counts.set(stage, n + 1);
    const script = this.options.stages?.[stage];
    if (typeof script === 'function') return script(input, n);
    if (Array.isArray(script) && script.length) return script[Math.min(n, script.length - 1)]!;
    return this.defaultResult(stage, input);
  }

  private defaultResult(stage: GateStage, input: GateStageInput): GateResult[] {
    switch (stage) {
      case 'plan':
        return [input.plan?.trim() ? gatePass('plan') : gateFail('plan', 'plan is empty')];
      case 'g3': {
        const { maxCritical, maxMajor } = this.options.verdict ?? { maxCritical: 0, maxMajor: 0 };
        const findings = input.review?.findings ?? [];
        const critical = findings.filter((f) => f.severity === 'critical').length;
        const major = findings.filter((f) => f.severity === 'major').length;
        if (critical > maxCritical || major > maxMajor) {
          return [{ gate: 'verdict', status: 'fail', summary: `critical=${critical} major=${major}`, findings }];
        }
        return [gatePass('verdict', `critical=${critical} major=${major}`)];
      }
      default:
        return [gatePass(stage)];
    }
  }
}
