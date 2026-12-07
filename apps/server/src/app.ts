import {
  AuditLog,
  CrossEventStore,
  FallbackDecider,
  FileSkillRegistry,
  GitWorkspace,
  Orchestrator,
  type OrchestratorDeps,
  ProjectStore,
  ScriptGateRunner,
  ProposalStore,
  TaskDepStore,
  TaskStore,
  aidevHome,
  createDecider,
  openDatabase,
  seedBuiltinSkills,
  skillsDir,
  type Db,
} from '@aidev/core';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { STATE_CHANGING_METHODS, isLocalHostHeader, isLocalOrigin } from './origin.js';
import { ModelChecker } from './modelCheck.js';
import { createProviders, defaultReviewerProvider, parseFakeMode, parseFakeUnavailable, parseReviewer, type FakeMode, type Providers, type ReviewerKind } from './providers.js';
import { registerRoutes } from './routes.js';
import { childStepSummary } from './summary.js';
import { defaultAgents } from './agents.js';
import { SettingsStore, type AgentProviderId } from './settings.js';
import type { SseConnection } from './sse.js';
import { FakeModeWorkspace } from './workspace.js';

export interface AppOptions {
  env?: NodeJS.ProcessEnv;
  /** Overrides AIDEV_FAKE. */
  fakeMode?: FakeMode | null;
  /** Overrides AIDEV_REVIEWER (ignored in fake mode). */
  reviewer?: ReviewerKind;
  /** Delay between fake agent events (ms). Default AIDEV_FAKE_DELAY_MS or 300. */
  fakeDelayMs?: number;
  /** Directory with the built web app; null disables static serving. Default: apps/web/dist next to this package. */
  webDist?: string | null;
  logger?: boolean;
  /** Test hook: replace the providers. */
  providers?: Providers;
  sseHeartbeatMs?: number;
  /** The port the server will listen on (for the Origin check). Default PORT or 4317. */
  port?: number;
  /** The Vite dev server port that may call the API. Default AIDEV_DEV_PORT or 5173. */
  devPort?: number;
  /** Test hook: clock for the model-check cache (B-010). */
  now?: () => number;
  /** B-064: coordinator debounce (ms). Default AIDEV_COORDINATOR_DEBOUNCE_MS or the core default (30 s). */
  coordinatorDebounceMs?: number;
  /** B-112 (D-183): waits before an agent turn is retried after a temporary provider error (tests pass short ones); default in core. */
  agentRetryDelaysMs?: readonly number[];
}

export interface AppContext {
  db: Db;
  orchestrator: Orchestrator;
  projects: ProjectStore;
  tasks: TaskStore;
  audit: AuditLog;
  skills: FileSkillRegistry;
  settings: SettingsStore;
  /** Model access checks + 10-minute cache (B-010). */
  modelCheck: ModelChecker;
  fakeMode: FakeMode | null;
  /** The default reviewer (task without its own; B-006): 'codex' | 'claude' | 'copilot' (Settings only, B-069), or 'fake' in fake mode. */
  readonly reviewer: AgentProviderId | 'fake';
  env: NodeJS.ProcessEnv;
  sseHeartbeatMs?: number;
  /** Open SSE connections, ended on shutdown. */
  sse: Set<SseConnection>;
  /** The collaborators the orchestrator was built with (for wiring tests). */
  deps: OrchestratorDeps;
}

export function defaultWebDist(): string {
  // apps/server/dist/app.js (or src/app.ts) -> apps/web/dist
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
}

export async function buildApp(opts: AppOptions = {}): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const env = opts.env ?? process.env;
  const fakeMode = opts.fakeMode !== undefined ? opts.fakeMode : parseFakeMode(env.AIDEV_FAKE);
  // AIDEV_REVIEWER is ignored (not even validated) in fake mode.
  const reviewerKind = fakeMode ? undefined : (opts.reviewer ?? parseReviewer(env.AIDEV_REVIEWER));
  const db = openDatabase({ env });
  const projects = new ProjectStore(db);
  const tasks = new TaskStore(db);
  const audit = new AuditLog(db);
  // An unsaved defaultReviewer falls back to AIDEV_REVIEWER (B-006).
  const settings = new SettingsStore(db, { defaultReviewerProvider: reviewerKind });

  await seedBuiltinSkills(skillsDir(env));
  const skills = new FileSkillRegistry(skillsDir(env));

  const delayRaw = Number(env.AIDEV_FAKE_DELAY_MS);
  const providers =
    opts.providers ??
    createProviders({
      fakeMode,
      fakeDelayMs: opts.fakeDelayMs ?? (env.AIDEV_FAKE_DELAY_MS && Number.isFinite(delayRaw) ? delayRaw : 300),
      fakeUnavailableModels: parseFakeUnavailable(env.AIDEV_FAKE_UNAVAILABLE),
      settings,
      reviewer: reviewerKind,
    });

  const deps: OrchestratorDeps = {
      tasks,
      projects,
      audit,
      implementer: providers.implementer,
      reviewer: providers.reviewer,
      ...(providers.resolve ? { resolveProvider: providers.resolve } : {}),
      gates: new ScriptGateRunner(),
      // Fake mode must not have side effects outside the machine: no Jev, no gh, push only to local remotes.
      workspace: providers.fakeMode ? new FakeModeWorkspace({ home: aidevHome(env) }) : new GitWorkspace({ home: aidevHome(env) }),
      decider: providers.fakeMode ? new FallbackDecider() : createDecider(env),
      skills,
      allowFlowsWithoutReview: () => settings.get().allowFlowsWithoutReview,
      // B-066: roster defaults for flow steps that name an agent (same as GET /api/agents).
      agentDefaults: () => defaultAgents(settings),
      // B-108: the coordinator's own model/effort (Settings `defaultCoordinator`); unset fields follow the implementer default.
      coordinatorDefault: () => {
        const c = settings.get().defaultCoordinator;
        return { ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) };
      },
      // B-057: overlap detection between sessions of one project.
      crossEvents: new CrossEventStore(db),
      // B-058: task dependencies (after/stack).
      taskDeps: new TaskDepStore(db),
      // B-063: coordinator proposals; a split creates all its tasks or none.
      proposals: new ProposalStore(db),
      transaction: (fn) => db.transaction(fn)(),
      // B-064: the coordinator sees each child session's stepper (as `/summary`), never its transcript.
      childSummary: (t) => childStepSummary(audit, t),
  };
  const saved = settings.get();
  const orchestrator = new Orchestrator(deps, {
    maxIterations: saved.defaultMaxIterations,
    defaultBudgetCap: saved.defaultBudgetCap,
    // B-026: scheduler limits from Settings (defaults: 2 sessions, 1 per project, no per-provider cap).
    maxParallel: saved.maxParallel,
    maxPerProject: saved.maxPerProject,
    providerConcurrency: saved.providerConcurrency,
    coordinatorMaxTurns: saved.coordinatorMaxTurns,
    // B-064: tests and fake runs may shorten the debounce (AIDEV_COORDINATOR_DEBOUNCE_MS); default 30 s.
    ...(opts.agentRetryDelaysMs ? { agentRetryDelaysMs: opts.agentRetryDelaysMs } : {}),
    ...(opts.coordinatorDebounceMs !== undefined ? { coordinatorDebounceMs: opts.coordinatorDebounceMs } : env.AIDEV_COORDINATOR_DEBOUNCE_MS && Number.isFinite(Number(env.AIDEV_COORDINATOR_DEBOUNCE_MS)) ? { coordinatorDebounceMs: Number(env.AIDEV_COORDINATOR_DEBOUNCE_MS) } : {}),
  });
  // D-07: tasks left mid-run by a previous process are marked FAILED (interrupted).
  orchestrator.recover();

  const ctx: AppContext = {
    db,
    orchestrator,
    projects,
    tasks,
    audit,
    skills,
    settings,
    modelCheck: new ModelChecker({
      now: opts.now,
      provider: (id) => providers.check?.(id) ?? (providers.resolve ? providers.resolve('reviewer', id) : providers.reviewer),
    }),
    fakeMode: providers.fakeMode,
    // The effective default reviewer, read per request: a saved Settings default can change it (B-006).
    get reviewer(): AgentProviderId | 'fake' {
      if (providers.fakeMode) return 'fake';
      if (providers.resolve) return defaultReviewerProvider(settings);
      return providers.reviewerKind ?? reviewerKind ?? 'codex';
    },
    env,
    sseHeartbeatMs: opts.sseHeartbeatMs,
    sse: new Set(),
    deps,
  };

  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 });

  const ownPort = opts.port ?? (Number(env.PORT) || 4317);
  const devPort = opts.devPort ?? (Number(env.AIDEV_DEV_PORT) || 5173);

  // D-15: local use only. Host check blocks DNS rebinding; Origin check blocks cross-site writes.
  app.addHook('onRequest', async (req, reply) => {
    if (!isLocalHostHeader(req.headers.host)) return reply.code(403).send({ error: 'forbidden host' });
    const origin = req.headers.origin;
    if (origin !== undefined && STATE_CHANGING_METHODS.has(req.method)) {
      const ports = new Set([ownPort, devPort]);
      const bound = (app.server.address() as AddressInfo | null)?.port;
      if (bound) ports.add(bound);
      if (isLocalOrigin(origin, ports)) return undefined;
      return reply.code(403).send({ error: 'forbidden origin' });
    }
    return undefined;
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    // `extra` (HttpError of skills.ts): e.g. `issues` of a 400.
    const extra = status < 500 ? (err as { extra?: Record<string, unknown> }).extra : undefined;
    void reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message, ...extra });
  });

  registerRoutes(app, ctx);

  const webDist = opts.webDist === undefined ? defaultWebDist() : opts.webDist;
  if (webDist && existsSync(join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    // Client-side routing: any other GET that is not the API serves the app shell.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.type('text/html').sendFile('index.html');
      return reply.code(404).send({ error: 'not found' });
    });
  }

  // Shutdown: end open SSE streams first (they would keep the server from closing).
  app.addHook('preClose', async () => {
    for (const c of [...ctx.sse]) c.close();
  });
  app.addHook('onClose', async () => {
    // D-86: abort the running task and kill its gate process tree without recording a terminal state;
    // recover() marks it FAILED `interrupted` on the next start (D-07).
    await orchestrator.shutdown();
    try {
      db.close();
    } catch {
      // already closed
    }
  });

  return { app, ctx };
}
