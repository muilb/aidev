export type * from './types.js';
export {
  GATES_CONFIG_PATH,
  DEFAULT_GATE_TIMEOUT_SEC,
  EDIT_GATE_TIMEOUT_SEC,
  GatesConfigError,
  defaultGatesConfig,
  loadGatesConfig,
  parseGatesConfig,
  type GatesConfig,
} from './config.js';
export { ScriptGateRunner, ScriptGateSession, defaultMaxParallel, gateBatches, type ScriptGateRunnerOptions } from './runner.js';
export { GateResultCache, DEFAULT_GATE_CACHE_ENTRIES, gateCache, gateCacheKey, type GateCacheContext } from './cache.js';
export {
  runScriptGate,
  parseGateStdout,
  hashGateCommand,
  referencedScripts,
  defaultGateEnv,
  SCRUBBED_ENV_VARS,
  toGateResult,
  capMessage,
  OUTPUT_TAIL_LINES,
  MAX_CONTRACT_FINDINGS,
  MAX_FINDING_MESSAGE_CHARS,
  MAX_METRICS,
  MAX_CACHE_KEY_CHARS,
  parseMetrics,
  type ParsedContract,
  type ScriptGateContext,
} from './scriptGate.js';
export {
  defaultPythonResolver,
  resolveGateLaunch,
  PYTHON_MISSING_MESSAGE,
  type PythonLauncher,
  type PythonResolver,
  type GateLaunch,
} from './runtime.js';
export {
  GATE_CONTEXT_VERSION,
  GATE_CONTEXT_ENV,
  GateContextFile,
  buildGateContext,
  type GateContextV2,
  type GateContextInput,
  type GateContextResult,
} from './context.js';
export { runCommand, killProcessTree, type RunCommandInput, type RunCommandResult } from './process.js';
export {
  INTEGRITY_GATE,
  captureIntegrityBaseline,
  runIntegrityGate,
  countTests,
  countSkipMarkers,
  isTestFile,
  isLintOrTestConfig,
  isManifest,
  manifestSections,
  languageOf,
  stripComments,
  type TestLanguage,
  type IntegrityBaseline,
} from './integrity.js';
export { PLAN_GATE, VERDICT_GATE, DIFF_SIZE_GATE, planGate, verdictGate, diffSizeGate } from './builtin.js';
export { snapshotWorktree, snapshotDir, hashFile, MAX_HASHED_FILE_BYTES, diffSnapshots, type Snapshot, type SnapshotDiff } from './snapshot.js';
export {
  selfTestGate,
  GateSelfTestError,
  GATE_FIXTURES_DIR,
  type GateSelfTestResult,
  type GateSelfTestOptions,
  type FixtureCaseResult,
  type FixtureKind,
} from './selfTest.js';
export { globMatch, matchesAny } from './glob.js';
export { KeyedMutex, LockAbortedError, PROJECT_LOCK, acquireGateLocks, gateLockKey, gateLocks, parseGateLockKey, withLock, type HeldGateLock, type LockRelease, type LockedResult } from './locks.js';
export { BUILTIN_PREFIX, builtinGateNames, findBuiltinGate, hashBuiltinGate, runBuiltinGate, validateBuiltinUse } from './builtinGates.js';
export type { BuiltinGate, BuiltinOutcome, BuiltinRunContext } from './builtinCore.js';
