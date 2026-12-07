export type Tone = 'run' | 'wait' | 'ok' | 'bad' | 'idle';

const LABELS: Record<string, string> = {
  CREATED: 'Queued',
  PLANNING: 'Planning',
  G_PLAN: 'Checking plan',
  AWAITING_PLAN_APPROVAL: 'Awaiting plan approval',
  IMPLEMENTING: 'Implementing',
  G1: 'Gate G1',
  G2: 'Gate G2',
  VERIFYING_FINDINGS: 'Verifying findings',
  REVIEWING: 'Reviewing',
  G3: 'Gate G3',
  G4: 'Gate G4',
  AWAITING_PR_APPROVAL: 'Awaiting PR approval',
  PR_CREATED: 'PR created',
  STOPPED: 'Stopped',
  FAILED: 'Failed',
};

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * Whether the branch reached a remote. The workspace returns a `file://<repo>#<branch>` result exactly when
 * nothing was pushed (no remote, or fake mode skipped a network remote); every other result follows a push
 * (a PR, a compare link, or `<remote>#<branch>` for a remote without a web URL such as a local bare repo).
 */
export function branchPushed(pr: { kind?: string | null; url?: string | null }): boolean {
  if (pr.kind === 'pr') return true;
  return !!pr.url && !/^file:/i.test(pr.url);
}

/** What a PR_CREATED task really produced: only a real http(s) PR URL deserves the word "PR". */
export function outcomeLabel(state: string, pr?: { kind?: string | null; url?: string | null }): string {
  if (state !== 'PR_CREATED' || !pr) return stateLabel(state);
  const web = !!pr.url && /^https?:\/\//.test(pr.url);
  if (pr.kind === 'pr' && web) return 'PR created';
  return branchPushed(pr) ? 'Branch pushed' : 'Branch ready';
}

export function stateLabel(state: string): string {
  return LABELS[state] ?? state;
}

export function stateTone(state: string): Tone {
  if (state === 'PR_CREATED') return 'ok';
  if (state === 'FAILED') return 'bad';
  if (state === 'STOPPED') return 'idle';
  if (state === 'CREATED' || state.startsWith('AWAITING')) return 'wait';
  return 'run';
}

const REASONS: Record<string, string> = {
  max_iterations: 'Reached the maximum number of iterations',
  stuck: 'Stuck: the same findings came back twice in a row',
  agent_error: 'The agent reported an error',
  model_unavailable: 'The model does not exist or this account has no access to it',
  agent_timeout: 'The agent timed out',
  review_parse_error: 'The review could not be parsed',
  gate_env_error: 'A gate could not run because of the environment (missing tool, bad command) after retries',
  plan_gate_failed: 'The plan did not pass its gate (it was empty, or files changed during planning)',
  step_failed: 'A step of the flow failed and the flow ends the task there (on_fail: fail)',
  interrupted: 'The server was stopped or restarted while the task was running; start the task again',
  config_error: 'Invalid .aidev/gates.yaml, skill or flow file (or an unknown flow): fix it, commit it, and start a new task',
  workspace_error: 'A git operation in the task worktree failed (create, commit, restore, or the branch moved)',
  pr_error: 'Pushing the branch or creating the pull request failed; the branch is kept in the worktree',
  internal_error: 'Internal error',
  user_stop: 'Stopped by the user',
  pr_rejected: 'The PR was rejected',
  budget: 'The token budget was used up; the work so far is kept. Raise the budget to continue',
  coordinator_done: 'The coordinator used its turns (or every session of the epic ended); its open proposals can still be approved or rejected',
};

export const KNOWN_REASONS = Object.keys(REASONS);

export interface HintAction {
  kind: 'settings' | 'clone';
  label: string;
  /** Route to open. */
  to: string;
}

export interface ErrorHint {
  kind: 'quota' | 'auth' | 'model' | 'temporary';
  text: string;
  /** Route to link to, if any. */
  link?: string;
  /** Buttons for the error card (in order). `clone` only when the task id is known. */
  actions: HintAction[];
  /** Model name quoted in the error (kind `model`), if any. */
  model?: string;
}

/** Same logic as `extractModelName` in core (providers/errors.ts): the model quoted in a model error. */
export function extractModelName(message: string): string | undefined {
  return /\bmodel\s+`([^`\n]+)`/i.exec(message)?.[1] ?? /`([^`\n]+)`\s+model\b/i.exec(message)?.[1];
}

export const cloneRoute = (taskId: string) => `/new?from=${encodeURIComponent(taskId)}`;

/**
 * D-55/D-97: agent errors start with `quota:`, `auth:` or `model:`; a task that ended with
 * `model_unavailable` is a model error whatever its detail says.
 */
export function errorHint(message: string | null | undefined, ctx: { endReason?: string | null; taskId?: string } = {}): ErrorHint | undefined {
  const raw = message ?? '';
  const m = raw.trimStart().toLowerCase();
  const clone: HintAction[] = ctx.taskId ? [{ kind: 'clone', label: 'New session with same settings', to: cloneRoute(ctx.taskId) }] : [];
  const settings: HintAction = { kind: 'settings', label: 'Open Settings', to: '/settings' };
  if (m.startsWith('quota:')) {
    return { kind: 'quota', text: 'Usage limit reached. Wait for the limit to reset, or switch to an API key.', actions: clone };
  }
  if (m.startsWith('auth:')) {
    return { kind: 'auth', text: 'Not logged in. Check the sign-in status in Settings.', link: '/settings', actions: [settings, ...clone] };
  }
  if (m.startsWith('model:') || ctx.endReason === 'model_unavailable') {
    const model = extractModelName(raw);
    return {
      kind: 'model',
      text: `${model ? `The model "${model}"` : 'The configured model'} is not available to this account. Choose another model in Settings, then start a new session.`,
      link: '/settings',
      actions: [settings, ...clone],
      ...(model ? { model } : {}),
    };
  }
  // B-112 (D-183): server overload, 5xx or a dropped connection. The harness already ran the turn again a few times.
  if (isTemporaryProviderError(raw)) {
    const what = 'The provider was overloaded or could not be reached. This is usually temporary.';
    return { kind: 'temporary', text: ctx.taskId ? `${what} aidev tried the turn again and it kept failing: start the session again in a few minutes.` : what, actions: clone };
  }
  return undefined;
}

/** B-112: the web's copy of core `isTransientAgentError` (the web does not import core); keep the two in step. */
export function isTemporaryProviderError(message: string): boolean {
  if (/usage limit|quota|credit|billing|rate.?limit|\b4\d\d\b/i.test(message)) return false;
  return /\boverloaded(_error)?\b|\b(api error|status( code)?|http):? ?(500|502|503|504|529)\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bsocket hang up\b|\bfetch failed\b|\bconnection error\b/i.test(message);
}

export function reasonLabel(reason: string | null | undefined): string {
  return reason ? (REASONS[reason] ?? reason) : '';
}

export function formatTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDateTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

export function formatTokens(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** One-line summary of a tool call input for the timeline. */
export function summarizeToolInput(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return truncate(input, 160);
  if (typeof input === 'object') {
    const o = input as Record<string, unknown>;
    for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description']) {
      if (typeof o[key] === 'string') return truncate(o[key] as string, 160);
    }
    try {
      return truncate(JSON.stringify(input), 160);
    } catch {
      return '';
    }
  }
  return String(input);
}

export function iterationTitle(iteration: number): string {
  return iteration === 0 ? 'Setup and planning' : `Iteration ${iteration}`;
}

/** Like localInputToIso, but for an inclusive upper bound: the end of the selected minute. */
export function localInputToEndIso(v: string): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : new Date(d.getTime() + 59_999).toISOString();
}

/** Local `datetime-local` input value (no zone) → ISO string, or undefined when empty/invalid. */
export function localInputToIso(v: string): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const ROLE_NAMES: Record<string, string> = { implementer: 'Claude', reviewer: 'Codex' };
const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

/**
 * Display name of the agent that actually ran: the provider id when it names a vendor, else the
 * active reviewer from /api/meta (AIDEV_REVIEWER, D-95), else the role default.
 */
export function agentName(role: string, providerId?: string, reviewer?: string): string {
  if (providerId && PROVIDER_NAMES[providerId]) return PROVIDER_NAMES[providerId]!;
  if (role === 'reviewer' && reviewer && PROVIDER_NAMES[reviewer]) return PROVIDER_NAMES[reviewer]!;
  return ROLE_NAMES[role] ?? role;
}

/**
 * B-107: options of the Audit page's Type filter: the types the server reports, by name. The selected type stays listed
 * (count 0) when the other filters no longer match any event of it, so the select never shows a value it does not offer.
 */
export function auditTypeOptions(types: readonly { type: string; count: number }[], selected: string): { type: string; count: number }[] {
  const list = [...types].sort((a, b) => a.type.localeCompare(b.type));
  if (selected && !list.some((t) => t.type === selected)) list.push({ type: selected, count: 0 });
  return list.sort((a, b) => a.type.localeCompare(b.type));
}

/** B-112: a wait in words: "30 s", "90 s", "3 min". */
export function waitText(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s} s`;
}

const PHASE_NAMES: Record<string, string> = { plan: 'planning', implement: 'implementing', review: 'reviewing', coordinate: 'coordinating' };
/** What kind of turn each phase is, for the tooltip of a turn named after its flow step. */
const PHASE_KINDS: Record<string, string> = { plan: 'a planning turn', implement: 'a writing turn', review: 'a review turn' };

/**
 * B-113: what an agent turn is doing, for its card. A flow step named after the turn type (`plan`, `implement`, `review`) keeps
 * the plain word ("implementing"). Any other step is named: the `test` step of flow test-first is a writing turn like
 * `implement`, and "implementing" was wrong for it. `title` says which turn type the step is.
 */
export function turnLabel(phase: string, step?: string): { text: string; title?: string } {
  if (!step || step === phase) return { text: PHASE_NAMES[phase] ?? phase };
  return { text: `step ${step}`, title: `Flow step "${step}": ${PHASE_KINDS[phase] ?? `a ${phase} turn`}` };
}
