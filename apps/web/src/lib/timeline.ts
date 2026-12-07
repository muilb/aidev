import { waitText } from './format';
import type { WireEvent } from './types';

/* Pure reducer turning the orchestrator event stream into the per-iteration timeline model. */

export interface FindingView {
  id?: string;
  file: string;
  line: number;
  severity: string;
  message: string;
  source?: string;
  /** B-068: every reviewer that reported it (review step with several agents). */
  sources?: string[];
}

/** B-067: one reviewer's vote in a merged review. */
export interface ReviewVoteView {
  agent: string;
  providerId?: string;
  verdict: 'pass' | 'fail' | 'error';
  error?: string;
}

export interface GateResultView {
  gate: string;
  status: 'pass' | 'fail' | 'env_error';
  summary: string;
  findings: FindingView[];
  durationMs?: number;
}

export type AgentEntry =
  | { kind: 'message'; text: string }
  | { kind: 'tool_call'; name: string; input: unknown; blocked: boolean; reason?: string; rule?: string }
  | { kind: 'file_change'; path: string }
  | { kind: 'usage'; inputTokens: number; outputTokens: number; /** B-109: the part of the input read from the prompt cache */ cacheReadTokens?: number }
  | { kind: 'error'; message: string }
  | { kind: 'done'; finalText: string };

interface Base {
  id: number;
  ts: string;
}

export type TimelineItem =
  | (Base & { kind: 'info'; title: string; detail?: string })
  | (Base & { kind: 'state'; from: string; to: string; reason?: string; detail?: string; pr?: { kind: string; url: string } })
  | (Base & { kind: 'agent'; role: string; phase: string; providerId: string; model?: string; /** B-108: the roster agent a flow step named (`agents.yaml`) */ agent?: string; /** B-113: id of the flow step that ran the turn */ step?: string; prompt?: string; entries: AgentEntry[]; finished: boolean; /** the task ended (Stop, failure) before this turn finished */ interrupted?: boolean; /** B-097: a coordinate turn whose reply failed validation (the coordinator was asked again) */ rejected?: { issues: string[]; attempt: number }; /** B-112: this turn ended with a temporary provider error and is run again after `waitMs` */ retry?: { attempt: number; retries: number; waitMs: number } })
  | (Base & { kind: 'gate'; stage: string; attempt: number; results: GateResultView[]; status: 'pass' | 'fail' | 'env_error' })
  | (Base & { kind: 'restored'; stage: string; discarded: string[] })
  /** B-070: a writing step broke a guard of its agent (read-only, allow_write, or the locked reproduction files) and failed (D-149). */
  | (Base & { kind: 'guard'; step: string; agent?: string; guard: string; findings: FindingView[] })
  /** B-070: the files the `repro` step wrote are now locked against the `fix` step (D-149). */
  | (Base & { kind: 'repro_locked'; files: string[] })
  | (Base & { kind: 'diff'; files: string[]; linesChanged: number; truncated: boolean; patch: string })
  | (Base & {
      kind: 'review';
      attempt: number;
      providerId?: string;
      verdict?: 'pass' | 'fail';
      findings: FindingView[];
      parseError?: string;
      /** B-067: the roster agent that reviewed (one vote of a merged review, or a step `agent`). */
      agent?: string;
      /** B-067: set on the merged result of several reviewers (`review_merged`). */
      merge?: string;
      votes?: ReviewVoteView[];
      /** B-067: the step failed because of reviewer errors. */
      error?: string;
    })
  | (Base & { kind: 'finding_check'; finding: FindingView; resolved: boolean; reason?: string })
  | (Base & { kind: 'approval_wait'; approval: 'plan' | 'pr' })
  | (Base & { kind: 'approval'; approval: 'plan' | 'pr'; approved: boolean; comment?: string; /** D-176: sent back for changes, not rejected. */ changes?: boolean })
  | (Base & { kind: 'pr'; prKind: string; url: string; note?: string })
  | (Base & { kind: 'resumed'; from: string; to: string; by: string; iteration: number; note?: string; reviewer?: { provider?: string; model?: string; effort?: string }; maxIterations?: number; previousEnd?: { reason?: string | null; detail?: string | null } })
  | (Base & { kind: 'finished'; state: string; reason?: string; detail?: string; iterations: number; pr?: { kind: string; url: string } });

export interface TimelineSection {
  iteration: number;
  items: TimelineItem[];
}

export interface TimelineModel {
  lastId: number;
  /** Latest state seen in the stream (null before the first task_state). */
  state: string | null;
  iteration: number;
  sections: TimelineSection[];
  /** Warnings recorded when the task was created (e.g. uncommitted .aidev/). */
  warnings: string[];
  /** Worktree path from workspace_created, used to shorten paths. */
  worktree?: string;
  /** Result of pr_created, if any. */
  pr?: { kind: string; url: string };
}

export const emptyTimeline: TimelineModel = { lastId: 0, state: null, iteration: 0, sections: [], warnings: [] };

function gateStatus(results: GateResultView[]): 'pass' | 'fail' | 'env_error' {
  if (results.some((r) => r.status === 'fail')) return 'fail';
  if (results.some((r) => r.status === 'env_error')) return 'env_error';
  return 'pass';
}

function toEntry(ev: Record<string, unknown>): AgentEntry | undefined {
  switch (ev.type) {
    case 'message':
      return { kind: 'message', text: String(ev.text ?? '') };
    case 'tool_call': {
      const input = ev.input as Record<string, unknown> | null;
      const blocked = typeof input === 'object' && input !== null && input.blocked === true;
      return {
        kind: 'tool_call',
        name: String(ev.name ?? ''),
        input: blocked ? input.input : input,
        blocked,
        ...(blocked ? { reason: String(input.reason ?? ''), rule: typeof input.rule === 'string' ? input.rule : undefined } : {}),
      };
    }
    case 'file_change':
      return { kind: 'file_change', path: String(ev.path ?? '') };
    case 'usage':
      return { kind: 'usage', inputTokens: Number(ev.inputTokens) || 0, outputTokens: Number(ev.outputTokens) || 0, ...(Number(ev.cacheReadTokens) > 0 ? { cacheReadTokens: Number(ev.cacheReadTokens) } : {}) };
    case 'error':
      return { kind: 'error', message: String(ev.message ?? '') };
    case 'done':
      return { kind: 'done', finalText: String(ev.finalText ?? '') };
    default:
      return undefined;
  }
}

function addItem(model: TimelineModel, iteration: number, item: TimelineItem): TimelineModel {
  const sections = model.sections.slice();
  const idx = sections.findIndex((s) => s.iteration === iteration);
  if (idx >= 0) sections[idx] = { ...sections[idx]!, items: [...sections[idx]!.items, item] };
  else {
    sections.push({ iteration, items: [item] });
    sections.sort((a, b) => a.iteration - b.iteration);
  }
  return { ...model, sections };
}

/** Replace the last item of a section. */
/** The task ended: no agent turn is still running (a turn cut off by Stop or a failure never sends `done`). */
function closeOpenAgents(model: TimelineModel): TimelineModel {
  const sections = model.sections.map((s) =>
    s.items.some((i) => i.kind === 'agent' && !i.finished)
      ? { ...s, items: s.items.map((i) => (i.kind === 'agent' && !i.finished ? { ...i, finished: true, interrupted: true } : i)) }
      : s,
  );
  return { ...model, sections };
}

/**
 * The running turn an agent event belongs to. An event that names its roster agent (B-108) goes to that agent's newest
 * running turn, wherever it stands: several reviewers run side by side and their events arrive mixed. Without a name
 * (no agent on the step, or a log from before B-108) it is the last item, as it always was.
 */
function lastOpenAgent(model: TimelineModel, iteration: number, role: string, phase: string, agent?: string): TimelineItem | undefined {
  const items = model.sections.find((s) => s.iteration === iteration)?.items;
  const open = (i: TimelineItem | undefined) => !!i && i.kind === 'agent' && !i.finished && i.role === role && i.phase === phase;
  if (agent) return items?.findLast((i) => open(i) && i.kind === 'agent' && i.agent === agent);
  const last = items?.at(-1);
  return open(last) ? last : undefined;
}

/**
 * B-109: a turn has one usage entry. A provider may report usage several times in a turn (Claude: once per model call);
 * they are added up into one entry, kept after the steps seen so far.
 */
function withEntry(entries: AgentEntry[], entry: AgentEntry): AgentEntry[] {
  if (entry.kind !== 'usage') return [...entries, entry];
  const prev = entries.find((e) => e.kind === 'usage');
  if (!prev || prev.kind !== 'usage') return [...entries, entry];
  const cached = (prev.cacheReadTokens ?? 0) + (entry.cacheReadTokens ?? 0);
  return [...entries.filter((e) => e !== prev), { kind: 'usage', inputTokens: prev.inputTokens + entry.inputTokens, outputTokens: prev.outputTokens + entry.outputTokens, ...(cached > 0 ? { cacheReadTokens: cached } : {}) }];
}

/** Replaces the item with the same id (see `lastOpenAgent`: not always the last one). */
function replaceItem(model: TimelineModel, iteration: number, item: TimelineItem): TimelineModel {
  const sections = model.sections.map((s) => (s.iteration === iteration ? { ...s, items: s.items.map((i) => (i.id === item.id ? item : i)) } : s));
  return { ...model, sections };
}

const findings = (v: unknown): FindingView[] => (Array.isArray(v) ? (v as FindingView[]) : []);

export function applyEvent(model: TimelineModel, ev: WireEvent): TimelineModel {
  if (ev.id <= model.lastId) return model;
  const d = (ev.data ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const base = { id: ev.id, ts: ev.ts };
  let m: TimelineModel = { ...model, lastId: ev.id };
  const it = typeof d.iteration === 'number' ? d.iteration : m.iteration;

  switch (ev.type) {
    case 'task_created':
      return addItem(m, 0, { ...base, kind: 'info', title: 'Task created', detail: d.description });
    case 'task_state': {
      m = { ...m, state: d.to, iteration: typeof d.iteration === 'number' ? d.iteration : m.iteration };
      return addItem(m, m.iteration, { ...base, kind: 'state', from: d.from, to: d.to, reason: d.reason, detail: d.detail, pr: d.to === 'PR_CREATED' ? m.pr : undefined });
    }
    case 'workspace_created':
      return addItem(typeof d.cwd === 'string' ? { ...m, worktree: d.cwd } : m, it, { ...base, kind: 'info', title: `Worktree ready on ${d.branch}`, detail: d.cwd });
    case 'skill_selected':
      return addItem(m, it, { ...base, kind: 'info', title: d.skill ? `Skill: ${d.skill}${d.auto ? ' (auto)' : ''}` : 'No skill' });
    case 'flow_selected':
      return addItem(m, it, { ...base, kind: 'info', title: `Flow: ${d.flow} (decider)` });
    case 'agent_prompt':
      return addItem(m, it, {
        ...base,
        kind: 'agent',
        role: d.role,
        phase: d.phase,
        providerId: d.providerId,
        ...(typeof d.model === 'string' && d.model ? { model: d.model } : {}),
        ...(typeof d.agent === 'string' && d.agent ? { agent: d.agent } : {}),
        ...(typeof d.step === 'string' && d.step ? { step: d.step } : {}),
        prompt: d.prompt,
        entries: [],
        finished: false,
      });
    case 'agent_event': {
      const entry = toEntry(d.event ?? {});
      if (!entry) return m;
      const agent = typeof d.agent === 'string' && d.agent ? d.agent : undefined;
      const open = lastOpenAgent(m, it, d.role, d.phase, agent);
      const finished = entry.kind === 'done' || entry.kind === 'error';
      if (open && open.kind === 'agent') {
        return replaceItem(m, it, { ...open, entries: withEntry(open.entries, entry), finished });
      }
      return addItem(m, it, { ...base, kind: 'agent', role: d.role, phase: d.phase, providerId: d.providerId, ...(agent ? { agent } : {}), ...(typeof d.step === 'string' && d.step ? { step: d.step } : {}), entries: [entry], finished });
    }
    case 'coordinator_output_invalid': {
      // B-097: the reply of the newest coordinate turn was rejected; the coordinator is asked again in the same session.
      const issues = Array.isArray(d.issues) ? (d.issues as unknown[]).map(String) : [];
      const attempt = Number(d.attempt) || 1;
      let marked = m;
      for (let i = m.sections.length - 1; i >= 0 && marked === m; i--) {
        const items = m.sections[i]!.items;
        for (let j = items.length - 1; j >= 0; j--) {
          const x = items[j]!;
          if (x.kind === 'agent' && x.phase === 'coordinate') {
            const sections = m.sections.map((s, si) => (si === i ? { ...s, items: s.items.map((y, yi) => (yi === j ? { ...x, rejected: { issues, attempt } } : y)) } : s));
            marked = { ...m, sections };
            break;
          }
        }
      }
      return addItem(marked, it, { ...base, kind: 'info', title: `Coordinator reply not valid (turn ${Number(d.turn) || '?'}, attempt ${attempt}): asked again` });
    }
    case 'coordinator_turn_failed':
      return addItem(m, it, { ...base, kind: 'info', title: `Coordinator turn ${Number(d.turn) || '?'} failed (${d.reason === 'read_only' ? 'read-only turn changed files' : 'no valid reply'})`, detail: typeof d.detail === 'string' ? d.detail : undefined });
    case 'gate_results': {
      const results = (d.results ?? []) as GateResultView[];
      return addItem(m, it, { ...base, kind: 'gate', stage: d.stage, attempt: d.attempt ?? 1, results, status: gateStatus(results) });
    }
    case 'commit':
      return addItem(m, it, { ...base, kind: 'info', title: d.sha ? `Committed ${String(d.sha).slice(0, 8)}` : 'Nothing to commit' });
    case 'diff':
      return addItem(m, it, {
        ...base,
        kind: 'diff',
        files: d.diff?.files ?? [],
        linesChanged: d.diff?.linesChanged ?? 0,
        truncated: !!d.truncated,
        patch: d.diff?.patch ?? '',
      });
    case 'workspace_restored':
      return addItem(m, it, { ...base, kind: 'restored', stage: d.stage, discarded: (d.discarded ?? []) as string[] });
    case 'step_guard_failed':
      return addItem(m, it, { ...base, kind: 'guard', step: String(d.step ?? ''), ...(typeof d.agent === 'string' ? { agent: d.agent } : {}), guard: String(d.guard ?? ''), findings: findings(d.findings) });
    case 'repro_files_locked':
      return addItem(m, it, { ...base, kind: 'repro_locked', files: Array.isArray(d.files) ? (d.files as unknown[]).map(String) : [] });
    case 'decider_error':
      return addItem(m, it, { ...base, kind: 'info', title: `Decider error (${d.call}), fallback used`, detail: d.error });
    case 'agent_retry': {
      // B-112 (D-183): the newest turn of this role and phase ended with a temporary provider error; the same turn runs again
      // after the wait. The turn's own card says so (an event line alone is folded away with the other events).
      const retry = { attempt: Number(d.attempt) || 1, retries: Number(d.retries) || 1, waitMs: Number(d.waitMs) || 0 };
      const agent = typeof d.agent === 'string' ? d.agent : undefined;
      const failed = m.sections.find((s) => s.iteration === it)?.items.findLast((i) => i.kind === 'agent' && i.role === d.role && i.phase === d.phase && (!agent || i.agent === agent));
      const marked = failed && failed.kind === 'agent' ? replaceItem(m, it, { ...failed, retry }) : m;
      return addItem(marked, it, { ...base, kind: 'info', title: `Temporary provider error: trying this turn again in ${waitText(retry.waitMs)} (retry ${retry.attempt} of ${retry.retries})`, detail: d.error });
    }
    case 'finding_check':
      return addItem(m, it, { ...base, kind: 'finding_check', finding: d.finding, resolved: !!d.resolution?.resolved, reason: d.resolution?.reason });
    case 'review':
      return addItem(m, it, {
        ...base,
        kind: 'review',
        attempt: d.attempt ?? 1,
        providerId: typeof d.providerId === 'string' ? d.providerId : undefined,
        verdict: d.review?.verdict,
        findings: findings(d.review?.findings),
        parseError: d.parseError,
        ...(typeof d.agent === 'string' ? { agent: d.agent } : {}),
      });
    case 'review_merged':
      return addItem(m, it, {
        ...base,
        kind: 'review',
        attempt: 1,
        verdict: d.verdict,
        findings: findings(d.findings),
        merge: typeof d.merge === 'string' ? d.merge : 'all-pass',
        votes: Array.isArray(d.verdicts) ? (d.verdicts as ReviewVoteView[]) : [],
        ...(typeof d.error === 'string' ? { error: d.error } : {}),
      });
    case 'awaiting_approval':
      return addItem(m, it, { ...base, kind: 'approval_wait', approval: d.kind });
    case 'approval':
      return addItem(m, it, { ...base, kind: 'approval', approval: d.kind, approved: !!d.approved, comment: d.comment, ...(d.changes ? { changes: true } : {}) });
    case 'approvals_changed': {
      // B-106 (D-177): the user changed what the session asks to approve.
      const label = (x: { approvePlan?: unknown; approvePR?: unknown } | undefined) => [x?.approvePlan && 'plan', x?.approvePR && 'PR'].filter(Boolean).join(' + ') || 'none';
      return addItem(m, it, { ...base, kind: 'info', title: `Approvals changed${d.epicTaskId ? ' for the epic' : ''}: ${label(d.previous)} → ${label(d)}` });
    }
    case 'task_rerun':
      // B-115: the user started a new session for this one; this session itself did not change.
      return addItem(m, it, { ...base, kind: 'info', title: `Run again from the start as session #${d.bySeq ?? '?'}` });
    case 'task_rerun_of': {
      const moved = Array.isArray(d.moved) ? (d.moved as { seq?: unknown }[]).map((x) => `#${String(x.seq ?? '?')}`) : [];
      return addItem(m, 0, { ...base, kind: 'info', title: `Started to run session #${d.ofSeq ?? '?'} again from the start`, ...(moved.length ? { detail: `${moved.join(', ')} now wait${moved.length === 1 ? 's' : ''} for this session` } : {}) });
    }
    case 'task_warning':
      return addItem({ ...m, warnings: [...m.warnings, ...((d.warnings ?? []) as string[])] }, 0, { ...base, kind: 'info', title: `Warning: ${(d.warnings ?? []).join('; ')}` });
    case 'pr_created':
      m = { ...m, pr: { kind: d.pr?.kind, url: d.pr?.url } };
      return addItem(m, it, { ...base, kind: 'pr', prKind: d.pr?.kind, url: d.pr?.url, note: d.pr?.note });
    case 'task_resumed':
      // B-022: the earlier task_finished is history, not the end; the run goes on in the same round section.
      return addItem({ ...m, iteration: typeof d.iteration === 'number' ? d.iteration : m.iteration }, it, {
        ...base,
        kind: 'resumed',
        from: String(d.from ?? ''),
        to: String(d.to ?? ''),
        by: String(d.by ?? 'user'),
        iteration: it,
        ...(typeof d.note === 'string' && d.note ? { note: d.note } : {}),
        ...(d.reviewer && typeof d.reviewer === 'object' ? { reviewer: d.reviewer } : {}),
        ...(typeof d.maxIterations === 'number' ? { maxIterations: d.maxIterations } : {}),
        ...(d.previousEnd && typeof d.previousEnd === 'object' ? { previousEnd: d.previousEnd } : {}),
      });
    case 'task_finished':
      return addItem(closeOpenAgents(m), it, { ...base, kind: 'finished', state: d.state, reason: d.reason, detail: d.detail, iterations: d.iterations ?? 0, pr: m.pr });
    default:
      return m;
  }
}

export function applyEvents(model: TimelineModel, events: WireEvent[]): TimelineModel {
  return events.reduce(applyEvent, model);
}

/** Why a guard failed, in words (D-149). */
export const GUARD_LABEL: Record<string, string> = {
  read_only: 'a read-only agent changed files',
  agent_scope: 'the agent wrote outside its allow_write',
  repro_lock: 'the fix changed the locked reproduction files',
};

/** All diff items, newest last. */
export function latestDiff(model: TimelineModel): Extract<TimelineItem, { kind: 'diff' }> | undefined {
  for (let i = model.sections.length - 1; i >= 0; i--) {
    const items = model.sections[i]!.items;
    for (let j = items.length - 1; j >= 0; j--) {
      const item = items[j]!;
      if (item.kind === 'diff') return item;
    }
  }
  return undefined;
}

export interface TurnSummary {
  /** Tool calls that ran, by tool name (blocked calls are not included). */
  toolCounts: Record<string, number>;
  /** Distinct changed files, relative to the worktree when it is known. */
  filesChanged: string[];
  /** Tool calls refused by G0. */
  blockedCount: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
  finalText: string;
  error?: string;
}

/** Path relative to the worktree when inside it; anything else is returned unchanged. */
export function relativePath(path: string, worktree?: string): string {
  if (!worktree) return path;
  const root = worktree.replace(/\/+$/, '');
  if (root === '') return path;
  if (path === root) return '.';
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/**
 * Free text (messages, details, tool inputs) with every `<worktree>/` prefix removed; the bare worktree path becomes `.`.
 * Without a worktree the text is returned unchanged (B-073).
 */
export function relativeText(text: string, worktree?: string): string {
  if (!worktree) return text;
  const root = worktree.replace(/\/+$/, '');
  if (root === '') return text;
  // Match the worktree only as a whole path: `<root>/...` or `<root>` followed by a non-name character.
  const re = new RegExp(`${root.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}(/|(?![\\w-]|\\.[\\w-]))`, 'g');
  return text.replace(re, (_m, sep: string) => (sep === '/' ? '' : '.'));
}

export function summarizeTurn(item: Extract<TimelineItem, { kind: 'agent' }>, worktree?: string): TurnSummary {
  const toolCounts: Record<string, number> = {};
  const files: string[] = [];
  let blockedCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let finalText = '';
  let error: string | undefined;
  for (const e of item.entries) {
    switch (e.kind) {
      case 'tool_call':
        if (e.blocked) blockedCount++;
        else toolCounts[e.name] = (toolCounts[e.name] ?? 0) + 1;
        break;
      case 'file_change': {
        const rel = relativePath(e.path, worktree);
        if (!files.includes(rel)) files.push(rel);
        break;
      }
      case 'usage':
        inputTokens += e.inputTokens;
        outputTokens += e.outputTokens;
        cacheReadTokens += e.cacheReadTokens ?? 0;
        break;
      case 'done':
        finalText = e.finalText;
        break;
      case 'error':
        error = e.message;
        break;
      default:
        break;
    }
  }
  return { toolCounts, filesChanged: files, blockedCount, usage: { inputTokens, outputTokens, cacheReadTokens }, finalText, ...(error !== undefined ? { error } : {}) };
}

/* ---- Inspector data (B-017) ---- */

export type InspectorTab = 'diff' | 'plan' | 'gates' | 'review' | 'flow' | 'logs';
export const INSPECTOR_TABS: InspectorTab[] = ['diff', 'plan', 'gates', 'review', 'flow', 'logs'];

type GateItem = Extract<TimelineItem, { kind: 'gate' }>;
type ReviewItem = Extract<TimelineItem, { kind: 'review' }>;

/** Gate stages grouped by iteration, in order. */
export function gateRounds(model: TimelineModel): { iteration: number; stages: GateItem[] }[] {
  const out: { iteration: number; stages: GateItem[] }[] = [];
  for (const s of model.sections) {
    const stages = s.items.filter((i): i is GateItem => i.kind === 'gate');
    if (stages.length > 0) out.push({ iteration: s.iteration, stages });
  }
  return out;
}

/**
 * B-067: the title of a review item. A merged review: `Merged review (majority): rev-a ✅, rev-b ❌, rev-c ⚠️ error`; one reviewer
 * of a step with agents (or a step `agent`): `Review by rev-a (Codex)`; otherwise `Review by <who>` as before.
 */
export function reviewTitle(item: Pick<ReviewItem, 'agent' | 'merge' | 'votes'>, who: string): string {
  if (item.merge !== undefined) {
    const votes = (item.votes ?? []).map((v) => `${v.agent} ${v.verdict === 'pass' ? '✅' : v.verdict === 'fail' ? '❌' : '⚠️ error'}`);
    return `Merged review (${item.merge})${votes.length ? `: ${votes.join(', ')}` : ''}`;
  }
  return item.agent ? `Review by ${item.agent} (${who})` : `Review by ${who}`;
}

/** B-068: the reviewers that reported a finding (`from rev-a, rev-b`), when known. */
export function findingSources(f: Pick<FindingView, 'sources'>): string | undefined {
  return f.sources && f.sources.length > 0 ? `from ${f.sources.join(', ')}` : undefined;
}

/** Reviews grouped by iteration, newest first. */
export function reviewRounds(model: TimelineModel): { iteration: number; review: ReviewItem }[] {
  const out: { iteration: number; review: ReviewItem }[] = [];
  for (const s of model.sections) for (const i of s.items) if (i.kind === 'review') out.push({ iteration: s.iteration, review: i });
  return out.reverse();
}

/** Tab that shows the details of a timeline item, if any. */
export function tabForItem(item: TimelineItem): InspectorTab | undefined {
  switch (item.kind) {
    case 'gate':
      return 'gates';
    case 'review':
      return 'review';
    case 'diff':
      return 'diff';
    default:
      return undefined;
  }
}

/** Small counters shown on the tab labels; undefined means no badge. */
export function inspectorBadges(model: TimelineModel, plan: string | null): Record<InspectorTab, number | undefined> {
  const diff = latestDiff(model);
  const gates = gateRounds(model).reduce((n, r) => n + r.stages.reduce((m, s) => m + s.results.length, 0), 0);
  const reviews = reviewRounds(model);
  return {
    diff: diff ? diff.files.length : undefined,
    plan: plan ? 1 : undefined,
    gates: gates > 0 ? gates : undefined,
    // B-081: the number of reviews (rounds), the same list the tab shows; it was the findings of the latest one, so a passing review read 0.
    review: reviews.length > 0 ? reviews.length : undefined,
    flow: undefined,
    logs: undefined,
  };
}

/** Model of the most recent agent turn that reports one (implementer preferred). */
export function currentModel(model: TimelineModel): string | undefined {
  let any: string | undefined;
  let impl: string | undefined;
  for (const s of model.sections)
    for (const i of s.items)
      if (i.kind === 'agent' && i.model) {
        any = i.model;
        if (i.role === 'implementer') impl = i.model;
      }
  return impl ?? any;
}

export type CompactSegment = { kind: 'item'; item: TimelineItem } | { kind: 'notes'; id: number; items: TimelineItem[] };

const NOTE_KINDS = new Set<TimelineItem['kind']>(['info', 'state', 'restored', 'repro_locked', 'finding_check']);

/** Fold runs of low-signal notes (state changes, info lines) into one collapsible segment. */
export function compactItems(items: TimelineItem[]): CompactSegment[] {
  const out: CompactSegment[] = [];
  for (const item of items) {
    if (!NOTE_KINDS.has(item.kind)) {
      out.push({ kind: 'item', item });
      continue;
    }
    const last = out.at(-1);
    if (last && last.kind === 'notes') last.items.push(item);
    else out.push({ kind: 'notes', id: item.id, items: [item] });
  }
  return out;
}

/** "Resumed from review by user" for a `resumed` item (the step the run continues from). */
export function resumedTitle(item: Extract<TimelineItem, { kind: 'resumed' }>): string {
  const step = item.to === 'IMPLEMENTING' ? 'implement' : item.to === 'REVIEWING' ? 'review' : item.to.toLowerCase();
  return `Resumed from ${step} by ${item.by}`;
}

/** Reviewer override as "codex · gpt-5.4 · effort high"; empty when nothing was overridden. */
export function reviewerOverrideText(r: { provider?: string; model?: string; effort?: string } | undefined): string {
  if (!r) return '';
  return [r.provider, r.model, r.effort ? `effort ${r.effort}` : ''].filter(Boolean).join(' · ');
}

/** Number of times the task was resumed. */
export function resumeCount(model: TimelineModel): number {
  let n = 0;
  for (const s of model.sections) for (const i of s.items) if (i.kind === 'resumed') n++;
  return n;
}
