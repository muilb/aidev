import {
  AuditLog,
  FileSkillRegistry,
  GitWorkspace,
  Orchestrator,
  ProjectStore,
  ScriptGateRunner,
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
import { STATE_CHANGING_METHODS, isLocalHostHeader, isLocalOrigin } from './origin.js';
import { createProviders, parseFakeMode, type FakeMode, type Providers } from './providers.js';
import { registerRoutes } from './routes.js';
import { SettingsStore } from './settings.js';

export interface AppOptions {
  env?: NodeJS.ProcessEnv;
  /** Overrides AIDEV_FAKE. */
  fakeMode?: FakeMode | null;
  /** Delay between fake agent events (ms). Default AIDEV_FAKE_DELAY_MS or 300. */
  fakeDelayMs?: number;
  /** Directory with the built web app; null disables static serving. Default: apps/web/dist next to this package. */
  webDist?: string | null;
  logger?: boolean;
  /** Test hook: replace the providers. */
  providers?: Providers;
  sseHeartbeatMs?: number;
}

export interface AppContext {
  db: Db;
  orchestrator: Orchestrator;
  projects: ProjectStore;
  tasks: TaskStore;
  audit: AuditLog;
  skills: FileSkillRegistry;
  settings: SettingsStore;
  fakeMode: FakeMode | null;
  env: NodeJS.ProcessEnv;
  sseHeartbeatMs?: number;
}

export function defaultWebDist(): string {
  // apps/server/dist/app.js (or src/app.ts) -> apps/web/dist
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
}

export async function buildApp(opts: AppOptions = {}): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const env = opts.env ?? process.env;
  const fakeMode = opts.fakeMode !== undefined ? opts.fakeMode : parseFakeMode(env.AIDEV_FAKE);
  const db = openDatabase({ env });
  const projects = new ProjectStore(db);
  const tasks = new TaskStore(db);
  const audit = new AuditLog(db);
  const settings = new SettingsStore(db);

  await seedBuiltinSkills(skillsDir(env));
  const skills = new FileSkillRegistry(skillsDir(env));

  const delayRaw = Number(env.AIDEV_FAKE_DELAY_MS);
  const providers =
    opts.providers ??
    createProviders({
      fakeMode,
      fakeDelayMs: opts.fakeDelayMs ?? (env.AIDEV_FAKE_DELAY_MS && Number.isFinite(delayRaw) ? delayRaw : 300),
      settings,
    });

  const orchestrator = new Orchestrator(
    {
      tasks,
      projects,
      audit,
      implementer: providers.implementer,
      reviewer: providers.reviewer,
      gates: new ScriptGateRunner(),
      workspace: new GitWorkspace({ home: aidevHome(env) }),
      decider: createDecider(env),
      skills,
    },
    { maxIterations: settings.get().defaultMaxIterations },
  );
  // D-07: tasks left mid-run by a previous process are marked FAILED (interrupted).
  orchestrator.recover();

  const ctx: AppContext = { db, orchestrator, projects, tasks, audit, skills, settings, fakeMode: providers.fakeMode, env, sseHeartbeatMs: opts.sseHeartbeatMs };

  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 });

  // D-15: local use only. Host check blocks DNS rebinding; Origin check blocks cross-site writes.
  app.addHook('onRequest', async (req, reply) => {
    if (!isLocalHostHeader(req.headers.host)) return reply.code(403).send({ error: 'forbidden host' });
    const origin = req.headers.origin;
    if (origin !== undefined && STATE_CHANGING_METHODS.has(req.method) && !isLocalOrigin(origin)) {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
    return undefined;
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    void reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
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

  app.addHook('onClose', async () => {
    // Stop a running task so it is recorded as STOPPED rather than left half-finished, then close the DB.
    const running = orchestrator.runningTaskId();
    if (running) orchestrator.stop(running);
    await Promise.race([orchestrator.whenIdle(), new Promise((r) => setTimeout(r, 5000).unref())]);
    try {
      db.close();
    } catch {
      // already closed
    }
  });

  return { app, ctx };
}
