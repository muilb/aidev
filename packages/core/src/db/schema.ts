import type Database from 'better-sqlite3';

/**
 * Schema migrations, tracked with PRAGMA user_version.
 * Append new entries; never edit an applied one.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    path        TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE tasks (
    id              TEXT PRIMARY KEY,
    seq             INTEGER NOT NULL UNIQUE,
    project_id      TEXT NOT NULL REFERENCES projects(id),
    description     TEXT NOT NULL,
    skill           TEXT,
    approve_plan    INTEGER NOT NULL DEFAULT 0,
    approve_pr      INTEGER NOT NULL DEFAULT 0,
    max_iterations  INTEGER,
    state           TEXT NOT NULL,
    iteration       INTEGER NOT NULL DEFAULT 0,
    end_reason      TEXT,
    end_detail      TEXT,
    plan            TEXT,
    branch          TEXT,
    worktree_path   TEXT,
    pr_url          TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX tasks_state ON tasks(state);
  CREATE INDEX tasks_project ON tasks(project_id);

  CREATE TABLE audit_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT,
    ts         TEXT NOT NULL,
    actor      TEXT NOT NULL,
    type       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    hash_prev  TEXT NOT NULL,
    hash       TEXT NOT NULL
  );
  CREATE INDEX audit_events_task ON audit_events(task_id, id);
  CREATE INDEX audit_events_ts ON audit_events(ts);

  -- audit_events is append-only (SPEC §9).
  CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
  CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
  `,
  // 2: keep the task's `skill` as requested (NULL = Auto) and store the resolved one separately; PR kind.
  `
  ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
  ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
  `,
  // 3: per-task agent selection (provider/model/effort for each role); all NULL = use the defaults.
  `
  ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
  ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
  ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
  ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
  ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
  ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
  `,
  // 4: resume groundwork (B-018): gate baselines captured at task start (opaque JSON from
  // GateSession.exportBaseline), the implementer's last SDK session id, the worktree base sha.
  `
  ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
  ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
  ALTER TABLE tasks ADD COLUMN base_ref TEXT;
  `,
  // 5: fork (B-023): the task this one was forked from and the commit its worktree started from.
  `
  ALTER TABLE tasks ADD COLUMN forked_from TEXT;
  ALTER TABLE tasks ADD COLUMN fork_point TEXT;
  `,
  // 6: flow engine (B-051): name of the flow the task runs; NULL = `standard`.
  `
  ALTER TABLE tasks ADD COLUMN flow TEXT;
  `,
  // 7: flow override (B-054): JSON of a full flow definition given at task creation (D-131); NULL = none.
  `
  ALTER TABLE tasks ADD COLUMN flow_def TEXT;
  `,
  // 8: cross-session events (B-057): one row per thing that concerns several tasks at once (kind
  // `overlap` now; decisions B-058, handoffs B-060 later). task_ids = JSON array of task ids, sorted;
  // payload = JSON (kind-specific); status open | resolved | dismissed; decision = JSON or NULL.
  `
  CREATE TABLE cross_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT NOT NULL,
    task_ids    TEXT NOT NULL,
    payload     TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'open',
    decision    TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX cross_events_kind_status ON cross_events(kind, status, id);
  CREATE INDEX cross_events_status ON cross_events(status, id);
  `,
  // 9: task dependencies (B-058): `task_id` does not start (or, once running, pauses at its next step boundary)
  // until `depends_on` is PR_CREATED. kind `after` = only order; `stack` = also start the worktree from
  // the last commit of `depends_on`'s branch.
  `
  CREATE TABLE task_deps (
    task_id     TEXT NOT NULL,
    depends_on  TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('after', 'stack')),
    created_at  TEXT NOT NULL,
    PRIMARY KEY (task_id, depends_on)
  );
  CREATE INDEX task_deps_depends_on ON task_deps(depends_on);
  `,
  // 10: coordinator (B-063): a task can have a parent (a coordinator task's children) and a kind
  // (`session` = an ordinary task, `coordinator` = proposes work, never writes). `proposals` = what a
  // coordinator suggests; nothing runs until the user approves (status open -> approved | rejected | failed).
  `
  ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
  ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'session';
  CREATE INDEX tasks_parent ON tasks(parent_task_id);
  CREATE TABLE proposals (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    coordinator_task_id TEXT NOT NULL,
    kind                TEXT NOT NULL CHECK (kind IN ('split', 'depends_on', 'stack', 'handoff', 'brief')),
    payload             TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected', 'failed')),
    decision            TEXT,
    created_at          TEXT NOT NULL,
    decided_at          TEXT
  );
  CREATE INDEX proposals_task ON proposals(coordinator_task_id, id);
  `,
  // 11: token budget (B-072): per-task cap on input + output tokens over all runs; NULL = the skill's, then the settings'.
  `
  ALTER TABLE tasks ADD COLUMN budget_cap INTEGER;
  `,
  // 12: board stats (B-088, D-163): `type IN (...) AND ts >= ?` over the last 24 hours of audit.
  `
  CREATE INDEX audit_events_type_ts ON audit_events(type, ts);
  `,
  // 13: roster agents of flow steps (B-108): JSON `{last, sessions}` — the SDK session id of each named agent's last turn
  // and the name of the agent that ran the last plan/writing turn (null = the default implementer). Read for "Ask the agent".
  `
  ALTER TABLE tasks ADD COLUMN agent_sessions TEXT;
  `,
  // 14: run again (B-115): the session this one replaces (it was started with "Run again from the start" on that one).
  `
  ALTER TABLE tasks ADD COLUMN rerun_of TEXT;
  CREATE INDEX tasks_rerun_of ON tasks(rerun_of);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Database.Database): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
