/**
 * Real GateRunner (SPEC §5, D-01): reads `.aidev/gates.yaml` from the worktree at task start,
 * captures the integrity baseline, then runs the gates of each stage.
 */
import { DEFAULT_GATE_TIMEOUT_SEC, loadGatesConfig, type GatesConfig } from './config.js';
import { diffSizeGate, planGate, verdictGate } from './builtin.js';
import { captureIntegrityBaseline, runIntegrityGate, INTEGRITY_GATE, type IntegrityBaseline } from './integrity.js';
import { runScriptGate } from './scriptGate.js';
import { snapshotWorktree } from './snapshot.js';
import type {
  GateDefinition,
  GateInitInput,
  GateLoopSettings,
  GateResult,
  GateRunner,
  GateSession,
  GateStage,
  GateStageInput,
} from './types.js';

export interface ScriptGateRunnerOptions {
  /** Timeout for gates without `timeout` (seconds). Default 600. */
  defaultTimeoutSec?: number;
  /** Base environment for gate processes. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export class ScriptGateRunner implements GateRunner {
  constructor(private readonly options: ScriptGateRunnerOptions = {}) {}

  /** Reads gates.yaml (throws GatesConfigError when invalid) and captures the baselines. */
  async init(input: GateInitInput): Promise<ScriptGateSession> {
    const cwd = input.workspace.cwd;
    const config = await loadGatesConfig(cwd);
    const baseline = await captureIntegrityBaseline(cwd);
    return new ScriptGateSession(config, baseline, input.extraGates, this.options);
  }
}

export class ScriptGateSession implements GateSession {
  readonly loop: GateLoopSettings;

  constructor(
    readonly config: GatesConfig,
    private readonly baseline: IntegrityBaseline,
    private readonly extraGates: GateDefinition[],
    private readonly options: ScriptGateRunnerOptions = {},
  ) {
    this.loop = config.maxIterations !== undefined ? { maxIterations: config.maxIterations } : {};
  }

  async run(stage: GateStage, input: GateStageInput): Promise<GateResult[]> {
    const cwd = input.workspace.cwd;
    const guard = async (gate: string, fn: () => Promise<GateResult> | GateResult): Promise<GateResult> => {
      try {
        return await fn();
      } catch (e) {
        return { gate, status: 'env_error', summary: `gate crashed: ${e instanceof Error ? e.message : String(e)}`, findings: [] };
      }
    };
    switch (stage) {
      case 'plan':
        return [await guard('plan', async () => planGate(input.plan, this.baseline.files, await snapshotWorktree(cwd)))];
      case 'g1': {
        const results = [await guard(INTEGRITY_GATE, () => runIntegrityGate(cwd, this.baseline))];
        for (const def of [...this.config.quick, ...this.extraGates]) results.push(await this.script(def, stage, input));
        return results;
      }
      case 'g2': {
        const results: GateResult[] = [];
        for (const def of this.config.full) results.push(await this.script(def, stage, input));
        return results;
      }
      case 'g3':
        return [await guard('verdict', () => verdictGate(input.review, this.config.verdict))];
      case 'g4':
        return [await guard('diff-size', () => diffSizeGate(input.diff, this.config.maxDiffLines))];
    }
  }

  private script(def: GateDefinition, stage: GateStage, input: GateStageInput): Promise<GateResult> {
    const env = {
      ...(this.options.env ?? process.env),
      AIDEV_TASK_ID: input.taskId,
      AIDEV_ITERATION: String(input.iteration),
      AIDEV_STAGE: stage,
    };
    return runScriptGate(def, {
      cwd: input.workspace.cwd,
      env,
      defaultTimeoutSec: this.options.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC,
    }).catch((e: unknown) => ({
      gate: def.name,
      status: 'env_error' as const,
      summary: `gate crashed: ${e instanceof Error ? e.message : String(e)}`,
      findings: [],
    }));
  }
}
