import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AuditLog,
  CrossEventStore,
  FakeDecider,
  FakeGateRunner,
  FakeProvider,
  FakeWorkspace,
  InMemorySkillRegistry,
  Orchestrator,
  ProposalStore,
  ProjectStore,
  TaskDepStore,
  TaskStore,
  openDatabase,
  type FakeDeciderOptions,
  type FakeGateRunnerOptions,
  type FakeProviderOptions,
  type FakeWorkspaceOptions,
  type OrchestratorConfig,
  type OrchestratorDeps,
  type OrchestratorEvent,
  type ResolveProvider,
  type Skill,
  type Task,
  type TaskState,
} from '../src/index.js';

export function tempDir(prefix = 'aidev-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface HarnessOptions {
  /** Implementer (and reviewer, unless `reviewer` is given). */
  provider?: FakeProviderOptions;
  reviewer?: FakeProviderOptions;
  gates?: FakeGateRunnerOptions;
  decider?: FakeDeciderOptions;
  skills?: Skill[];
  workspace?: Omit<FakeWorkspaceOptions, 'rootDir'>;
  config?: OrchestratorConfig;
  /** OrchestratorDeps.resolveProvider (B-006); absent = fixed implementer/reviewer. */
  resolveProvider?: ResolveProvider;
  /** B-108: Settings-side deps (`agentDefaults`, `coordinatorDefault`). */
  deps?: Pick<OrchestratorDeps, 'agentDefaults' | 'coordinatorDefault'>;
}

export function createHarness(opts: HarnessOptions = {}) {
  const home = tempDir();
  const db = openDatabase({ path: join(home, 'aidev.db') });
  const audit = new AuditLog(db);
  const tasks = new TaskStore(db);
  const projects = new ProjectStore(db);
  const crossEvents = new CrossEventStore(db);
  const taskDeps = new TaskDepStore(db);
  const proposals = new ProposalStore(db);
  const implementer = new FakeProvider(opts.provider);
  const reviewer = opts.reviewer ? new FakeProvider({ id: 'fake', ...opts.reviewer }) : implementer;
  const gates = new FakeGateRunner(opts.gates);
  const workspace = new FakeWorkspace({ rootDir: join(home, 'worktrees'), ...opts.workspace });
  const decider = new FakeDecider(opts.decider);
  const skills = new InMemorySkillRegistry(opts.skills ?? []);
  const orchestrator = new Orchestrator(
    { tasks, projects, audit, crossEvents, taskDeps, proposals, transaction: (fn) => db.transaction(fn)(), implementer, reviewer, gates, workspace, decider, skills, ...(opts.resolveProvider ? { resolveProvider: opts.resolveProvider } : {}), ...opts.deps },
    { agentTimeoutMs: 5_000, ...opts.config },
  );
  const events: OrchestratorEvent[] = [];
  orchestrator.subscribe((e) => events.push(e));
  const project = projects.create({ name: 'demo', path: join(home, 'repo') });

  return {
    home,
    db,
    audit,
    tasks,
    projects,
    crossEvents,
    taskDeps,
    proposals,
    implementer,
    reviewer,
    gates,
    workspace,
    decider,
    orchestrator,
    events,
    project,
    /** Create a task and wait until the queue is idle. */
    async run(input: Partial<Omit<Parameters<Orchestrator['createTask']>[0], 'projectId'>> = {}): Promise<Task> {
      const t = orchestrator.createTask({ projectId: project.id, description: 'Add a hello file', ...input });
      await orchestrator.whenIdle();
      return tasks.get(t.id)!;
    },
    states(taskId: string): TaskState[] {
      const s = events.filter((e) => e.type === 'task_state' && e.taskId === taskId) as Extract<OrchestratorEvent, { type: 'task_state' }>[];
      return s.length ? [s[0]!.from, ...s.map((e) => e.to)] : [];
    },
    close() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export type Harness = ReturnType<typeof createHarness>;
