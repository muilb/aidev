import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ErrorNote, Page } from '../components';
import { useLoad, useMeta } from '../hooks';
import { PROVIDER_LABEL, type ProviderId } from '../lib/agentDefaults';
import { ApiError, api } from '../lib/api';
import { skillDefaults, skillDefaultsText } from '../lib/skillYaml';
import { BUDGET_HINT, budgetCapPlaceholder, parseBudgetCap } from '../lib/budget';
import { fromParam, taskToFormValues } from '../lib/cloneTask';
import { canSubmit, checkRole, choicePayload, describePreview, effortChoices, EMPTY_CHOICE, isModelBlock, modelsFor, previewAgent, SOURCE_LABEL, STATUS_LABEL, STATUS_TONE, withChoiceProvider, type AgentChoice, type EffectivePreview, type Role, type RoleCheck } from '../lib/models';
import { draftFrom, flowChips, kindAndFlowBody, flowToYaml, flowWarnings, issuesOf, mapIssues, suggestedFlow, uncommittedWarnings, validateDraft, type FlowDraft, type FlowIssueWire, type FlowWire, type IssueMap } from '../lib/flow';
import { agentSummary, flowAgentsView, flowAgentWarnings, MERGE_LABEL, type AgentStep, type RosterAgent } from '../lib/agents';
import { FlowEditor } from './FlowEditor';
import { CoordinatorOption } from '../CoordinatorOption';
import { describeCoordinatorCreateError } from '../lib/board';
import type { ModelBlock, ModelView } from '../lib/types';

const ROLE_TITLE: Record<Role, string> = { implementer: 'Implementer', reviewer: 'Reviewer' };

function AgentRow({
  role, choice, onChange, preview, check, models, serverBlock,
}: {
  role: Role;
  choice: AgentChoice;
  onChange: (c: AgentChoice) => void;
  preview: EffectivePreview;
  check: RoleCheck;
  models: ModelView[];
  serverBlock?: ModelBlock;
}) {
  const provider = preview.provider.value;
  const suggestions = serverBlock ? serverBlock.suggestions : check.suggestions;
  return (
    <fieldset className="stack agent-row" data-testid={`task-agent-${role}`} data-blocked={check.blocked || !!serverBlock}>
      <legend>{ROLE_TITLE[role]}</legend>
      <div className="form-row">
        <label>
          <span>Provider</span>
          <select data-testid={`task-agent-${role}-provider`} value={choice.provider} onChange={(e) => onChange(withChoiceProvider(choice, e.target.value))} disabled={role === 'implementer'}>
            {role === 'implementer' ? (
              <option value="">Claude (always)</option>
            ) : (
              <>
                <option value="">Default ({PROVIDER_LABEL[provider as ProviderId] ?? provider})</option>
                {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABEL[p]}
                  </option>
                ))}
              </>
            )}
          </select>
        </label>
        <label className="grow">
          <span>Model</span>
          <input data-testid={`task-agent-${role}-model`} type="text" className="mono" list={`task-models-${role}`} spellCheck={false} value={choice.model} onChange={(e) => onChange({ ...choice, model: e.target.value })} placeholder={preview.model.value ?? 'SDK default'} />
          <datalist id={`task-models-${role}`}>
            {modelsFor(models, provider).map((m) => (
              <option key={m.model} value={m.model}>
                {STATUS_LABEL[m.status]}
              </option>
            ))}
          </datalist>
        </label>
        <label>
          <span>Effort</span>
          <select data-testid={`task-agent-${role}-effort`} value={choice.effort} onChange={(e) => onChange({ ...choice, effort: e.target.value })}>
            <option value="">{preview.effort.value ? `${preview.effort.value} (${SOURCE_LABEL[preview.effort.source]})` : 'SDK default'}</option>
            {effortChoices(provider).map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="row small" data-testid={`task-agent-${role}-effective`}>
        {preview.model.value && (
          <span className={`badge tone-${STATUS_TONE[check.status]}`} data-testid={`task-agent-${role}-status`} data-status={check.status}>
            <span className={`status-dot dot-${STATUS_TONE[check.status]}`} aria-hidden="true" />
            {STATUS_LABEL[check.status]}
          </span>
        )}
        <span className="muted">Runs with: {describePreview(preview)}</span>
      </div>
      {(check.blocked || serverBlock) && (
        <div className="alert alert-bad" role="alert" data-testid={`task-agent-${role}-error`}>
          {serverBlock ? serverBlock.error : check.reason}
          {suggestions.length > 0 && (
            <div className="row" style={{ flexWrap: 'wrap', marginTop: 6 }}>
              {suggestions.slice(0, 5).map((m) => (
                <button key={m} type="button" className="btn small" data-testid={`task-agent-${role}-suggest-${m}`} onClick={() => onChange({ ...choice, model: m })}>
                  Use {m}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}

function FlowChain({ flow, issues }: { flow: FlowWire; issues: IssueMap }) {
  const chips = flowChips(flow.steps);
  return (
    <ol className="flow-chain" data-testid="flow-steps" aria-label={`Steps of flow ${flow.name}`}>
      {chips.map((c, i) => (
        <li key={c.id} className="flow-chip" data-testid="flow-step" data-kind={c.kind} data-step-id={c.id} data-invalid={issues.byStep.has(i)}>
          <span className="flow-chip-label">{c.label}</span>
          {c.detail && <span className="flow-chip-detail mono">{c.detail}</span>}
          {c.backTo && (
            <span className="flow-chip-back" data-testid="flow-step-back" title={`On failure, go back to ${c.backTo}`}>
              ↩ {c.backTo}
            </span>
          )}
          {c.failEnds && <span className="flow-chip-back muted">on fail: end</span>}
          {issues.byStep.get(i)?.map((m) => (
            <span key={m} className="flow-chip-issue" role="alert" data-testid="flow-step-issue">
              {m}
            </span>
          ))}
        </li>
      ))}
    </ol>
  );
}

/** B-070: the agents of the chosen flow (each step that names one) with their roster entry, merge rule and warnings. */
function FlowAgents({ steps, roster, error }: { steps: readonly AgentStep[]; roster: readonly RosterAgent[]; error?: string }) {
  const views = flowAgentsView(steps, roster);
  // Without a roster every name would look unknown; the error line says why nothing is checked.
  const warnings = error ? [] : flowAgentWarnings(steps, roster);
  return (
    <div className="stack flow-agents" data-testid="flow-agents">
      {error && (
        <div className="alert alert-wait small" role="alert" data-testid="flow-agents-error">
          The agent roster could not be read: {error}
        </div>
      )}
      {views.length === 0 ? (
        <p className="hint" data-testid="flow-agents-none">
          No step names an agent: the implementer and reviewer below run every step.
        </p>
      ) : (
        <ul className="plain stack" aria-label="Agents of the flow steps">
          {views.map((v) => (
            <li key={v.stepId} className="flow-agents-step" data-testid="flow-agent-step" data-step={v.stepId} data-kind={v.kind}>
              <strong className="mono">{v.stepId}</strong>
              {v.merge && (
                <span className="badge tone-idle" data-testid="flow-agent-merge" data-merge={v.merge} title={MERGE_LABEL[v.merge]}>
                  merge: {v.merge}
                </span>
              )}
              <ul className="plain">
                {v.agents.map((a) => (
                  <li key={a.name} data-testid="flow-agent" data-agent={a.name} data-known={String(!!a.agent)} data-source={a.agent?.source ?? 'missing'}>
                    <code>@{a.name}</code> <span className="muted small">{a.summary}</span>
                    {a.agent && a.agent.source !== 'default' && <span className="badge tone-idle"> {a.agent.source}</span>}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {warnings.map((w) => (
        <div key={`${w.stepId}/${w.agent}/${w.kind}`} className={`alert ${w.kind === 'unknown' || w.kind === 'unsupported' ? 'alert-bad' : 'alert-wait'} small`} role="alert" data-testid="flow-agent-warning" data-kind={w.kind}>
          {w.message}
        </div>
      ))}
    </div>
  );
}

function RosterList({ roster }: { roster: readonly RosterAgent[] }) {
  if (roster.length === 0) return null;
  return (
    <details className="stack" data-testid="task-roster">
      <summary className="small muted">Agent roster ({roster.length})</summary>
      <ul className="plain">
        {roster.map((a) => (
          <li key={a.name} data-testid="roster-agent" data-agent={a.name} data-source={a.source}>
            <code>@{a.name}</code> <span className="muted small">{agentSummary(a)}</span> <span className="badge tone-idle">{a.source}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function NewTaskPage() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const projects = useLoad(() => api.projects());
  const settings = useLoad(() => api.settings());
  const modelList = useLoad(() => api.models());
  const meta = useMeta();
  const [agents, setAgents] = useState<Record<Role, AgentChoice>>({ implementer: EMPTY_CHOICE, reviewer: EMPTY_CHOICE });
  const [serverBlock, setServerBlock] = useState<ModelBlock>();
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  const [skill, setSkill] = useState('auto');
  const [approvePlan, setApprovePlan] = useState(false);
  const [approvePR, setApprovePR] = useState(false);
  const [maxIterations, setMaxIterations] = useState('');
  /** B-072/B-074: token cap as typed ("500k"); empty = the skill's or Settings' cap. */
  const [budgetCap, setBudgetCap] = useState('');
  const [description, setDescription] = useState('');
  const [flowChoice, setFlowChoice] = useState('auto');
  const [flowIssues, setFlowIssues] = useState<FlowIssueWire[]>([]);
  /** B-056: the edited copy of the chosen flow; sent as `flowOverride`. */
  const [draft, setDraft] = useState<FlowDraft>();
  const [saveNote, setSaveNote] = useState<{ ok: boolean; text: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** B-064b: create an epic coordinator instead of a session. */
  const [coordinator, setCoordinator] = useState(false);
  const asCoordinator = coordinator && !!settings.data?.coordinatorEnabled;

  const from = fromParam(params);
  const [fromNote, setFromNote] = useState<string>();
  useEffect(() => {
    if (!from) return;
    let cancelled = false;
    api
      .task(from)
      .then((t) => {
        if (cancelled) return;
        const v = taskToFormValues(t);
        setProjectId(v.projectId);
        setSkill(v.skill);
        setDescription(v.description);
        setApprovePlan(v.approvePlan);
        setApprovePR(v.approvePR);
        setMaxIterations(v.maxIterations);
        setAgents(v.agents ?? { implementer: EMPTY_CHOICE, reviewer: EMPTY_CHOICE });
        setFromNote(`Copied from session #${t.seq}. Change anything you like, then create the session.`);
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not load session ${from} to copy: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [from]);

  const list = projects.data ?? [];
  const selected = projectId || list[0]?.id || '';
  // Skills of the chosen repository too (`<repo>/.aidev/skills`, D-128).
  const skills = useLoad(() => api.skills(selected || undefined), [selected]);
  const skillList = skills.data?.skills ?? [];
  const chosen = skill === 'auto' ? undefined : skillList.find((s) => s.name === skill);
  const budget = parseBudgetCap(budgetCap, 0);
  const flowsLoad = useLoad(() => api.flows(selected || undefined), [selected]);
  const flowList = flowsLoad.data?.flows ?? [];
  const rosterLoad = useLoad(() => api.agents(selected || undefined), [selected]);
  const roster = rosterLoad.error ? [] : (rosterLoad.data?.agents ?? []);
  const flowWarn = flowWarnings(flowsLoad.data?.errors ?? []);
  const suggested = suggestedFlow(chosen, flowList);
  const shownFlow = flowList.find((f) => f.name === flowChoice);
  // B-111 (D-182): a session runs on the last commit; say so when the picked flow or its agents are only in the working directory.
  const flowSteps = draft ? draft.steps : (shownFlow?.steps ?? []);
  const notCommitted = uncommittedWarnings(draft ? undefined : shownFlow, flowSteps.some((st) => !!st.agent || !!st.agents?.length), rosterLoad.error ? undefined : rosterLoad.data?.uncommitted);
  const allowNoReview = !!settings.data?.allowFlowsWithoutReview;
  // The client checks an edited flow with the server's rules; server issues (e.g. an unknown gate) join them until the next edit.
  const draftIssues = draft ? validateDraft(draft, { allowFlowsWithoutReview: allowNoReview }) : [];
  const issueMap = mapIssues(draft ? [...draftIssues, ...flowIssues.filter((i) => !draftIssues.some((d) => d.path === i.path && d.message === i.message))] : flowIssues);
  const draftInvalid = draftIssues.length > 0;
  const pickFlow = (name: string) => {
    setFlowChoice(name);
    setFlowIssues([]);
    setDraft(undefined);
    setSaveNote(undefined);
  };
  const editDraft = (f: FlowDraft) => {
    setDraft(f);
    setFlowIssues([]);
    setSaveNote(undefined);
  };
  async function customize(name: string) {
    try {
      const d = await api.flowDetail(name, selected || undefined);
      editDraft(draftFrom(d.flow));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
  async function saveDraftAsFlow() {
    if (!draft) return;
    setSaving(true);
    setSaveNote(undefined);
    try {
      const r = await api.saveFlow(flowToYaml(draft));
      setSaveNote({ ok: true, text: `Saved as flow "${r.flow.name}" in ~/.aidev/flows.` });
      flowsLoad.reload();
    } catch (err) {
      const issues = err instanceof ApiError ? issuesOf(err.body) : [];
      setSaveNote({ ok: false, text: issues.length > 0 ? issues.map((i) => `${i.path ? `${i.path}: ` : ''}${i.message}`).join('; ') : err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }
  const preview = { settings: settings.data, metaReviewer: meta.data?.reviewer, skillAgents: chosen?.agents };
  const pickSkill = (name: string) => {
    setSkill(name);
    const d = skillDefaults(skillList.find((s) => s.name === name));
    setApprovePlan(d.approvePlan);
    setApprovePR(d.approvePR);
  };
  const previews: Record<Role, EffectivePreview> = { implementer: previewAgent('implementer', agents.implementer, preview), reviewer: previewAgent('reviewer', agents.reviewer, preview) };
  const checks: Record<Role, RoleCheck> = { implementer: checkRole('implementer', agents.implementer, preview, modelList.data), reviewer: checkRole('reviewer', agents.reviewer, preview, modelList.data) };
  const setAgent = (role: Role, c: AgentChoice) => {
    setAgents((a) => ({ ...a, [role]: c }));
    setServerBlock((b) => (b?.role === role ? undefined : b));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const max = maxIterations.trim() === '' ? null : Number(maxIterations);
      if (max !== null && (!Number.isInteger(max) || max < 1)) throw new Error('Max iterations must be a whole number of at least 1');
      const cap = parseBudgetCap(budgetCap, 0);
      if (cap.error) throw new Error(cap.error);
      const { task } = await api.createTask({
        projectId: selected,
        description: description.trim(),
        skill: skill === 'auto' || asCoordinator ? null : skill,
        approvePlan,
        approvePR,
        maxIterations: max,
        ...(cap.value !== undefined ? { budgetCap: cap.value } : {}),
        implementer: choicePayload(agents.implementer),
        reviewer: choicePayload(agents.reviewer),
        // B-110 (D-181): the flow chosen for an epic is the flow of the sessions it creates.
        ...kindAndFlowBody(asCoordinator, draft, flowChoice),
      });
      nav(`/tasks/${task.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400 && issuesOf(err.body).length > 0) setFlowIssues(issuesOf(err.body));
      if (err instanceof ApiError && err.status === 422 && isModelBlock(err.body)) {
        setServerBlock(err.body);
        modelList.reload();
      } else setError(describeCoordinatorCreateError(err) ?? (err instanceof Error ? err.message : String(err)));
      setBusy(false);
    }
  }

  return (
    <Page title="New session">
      {projects.data && list.length === 0 ? (
        <div className="empty" data-testid="no-projects">
          Register a repository first on the <Link to="/projects">Projects</Link> page.
        </div>
      ) : (
        <form className="card stack" onSubmit={submit} data-testid="task-form">
          {fromNote && (
            <div className="alert alert-wait" data-testid="task-from-note">
              {fromNote}
            </div>
          )}
          <div className="form-row">
            <label className="grow">
              <span>Repository</span>
              <select data-testid="task-project-select" value={selected} onChange={(e) => setProjectId(e.target.value)} required>
                {list.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.path})
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Skill</span>
              <select data-testid="task-skill-select" value={skill} onChange={(e) => pickSkill(e.target.value)}>
                <option value="auto">Auto (let aidev choose)</option>
                {skillList.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                    {s.kind === 'draft' ? ' (draft)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="narrow">
              <span>Max iterations</span>
              <input
                data-testid="task-max-iterations"
                type="number"
                min={1}
                max={50}
                value={maxIterations}
                onChange={(e) => setMaxIterations(e.target.value)}
                placeholder={chosen?.maxIterations !== undefined ? `${chosen.maxIterations} (skill)` : 'default'}
              />
            </label>
            <label className="narrow">
              <span title={BUDGET_HINT}>Token budget</span>
              <input
                data-testid="task-budget-cap"
                title={BUDGET_HINT}
                type="text"
                inputMode="numeric"
                aria-invalid={!!budget.error}
                value={budgetCap}
                onChange={(e) => setBudgetCap(e.target.value)}
                placeholder={budgetCapPlaceholder(chosen?.budgetCap, settings.data?.defaultBudgetCap)}
              />
            </label>
          </div>
          {budget.error && (
            <p className="field-error" role="alert">
              {budget.error}
            </p>
          )}
          <div className="skill-cards" role="group" aria-label="Skill" data-testid="task-skill-cards">
            <button type="button" className="skill-card" aria-pressed={skill === 'auto'} data-testid="task-skill-card" data-skill="auto" onClick={() => pickSkill('auto')}>
              <strong>Auto</strong>
              <span className="skill-card-desc">aidev picks the skill that fits the description. Draft skills are never picked.</span>
            </button>
            {skillList.map((s) => (
              <button type="button" key={s.name} className="skill-card" aria-pressed={skill === s.name} data-testid="task-skill-card" data-skill={s.name} data-kind={s.kind} onClick={() => pickSkill(s.name)}>
                <span className="skill-item-head">
                  <strong>{s.name}</strong>
                  {s.source === 'project' && <span className="badge tone-idle">project</span>}
                  {s.kind === 'draft' && <span className="badge tone-wait">draft</span>}
                </span>
                <span className="skill-card-desc">{s.whenToUse ?? s.description}</span>
              </button>
            ))}
          </div>
          {asCoordinator && (
            <p className="hint" data-testid="epic-unused-note">
              Not used for an epic: Skill, Max iterations and the reviewer. The coordinator names a skill for each session or leaves it to Auto; the implementer below is the coordinator&apos;s own model.
            </p>
          )}
          {chosen && !asCoordinator && (
            <p className="hint" data-testid="task-skill-note">
              {chosen.whenToUse ?? chosen.description}
              {skillDefaultsText(chosen) && <> (Skill defaults: {skillDefaultsText(chosen)}.)</>}
            </p>
          )}

          <fieldset className="stack" data-testid="task-flow">
            <legend>{asCoordinator ? 'Flow of the sessions of this epic' : 'Flow'}</legend>
            {asCoordinator && (
              <p className="hint" data-testid="epic-flow-note">
                The coordinator itself runs no flow. Every session it creates runs the flow you pick here, unless the coordinator names another flow for a part of a split. With Auto the flow is chosen for each session when it starts.
              </p>
            )}
            {flowWarn.length > 0 && (
              <div className="alert alert-wait" data-testid="flow-warnings">
                {flowWarn.map((w) => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            )}
            <div className="skill-cards" role="group" aria-label="Flow">
              <button type="button" className="skill-card" aria-pressed={flowChoice === 'auto'} data-testid="task-flow-card" data-flow="auto" onClick={() => pickFlow('auto')}>
                <strong>Auto — the Decider picks</strong>
                <span className="skill-card-desc">The Decider picks a flow that fits the description; falls back to the skill&apos;s default, then standard.</span>
              </button>
              {flowList.map((f) => (
                <button type="button" key={f.name} className="skill-card" aria-pressed={flowChoice === f.name} data-testid="task-flow-card" data-flow={f.name} data-source={f.source} onClick={() => pickFlow(f.name)}>
                  <span className="skill-item-head">
                    <strong>{f.name}</strong>
                    {f.source !== 'builtin' && <span className="badge tone-idle">{f.source}</span>}
                    {f.uncommitted === 'new' && (
                      <span className="badge tone-wait" data-testid="task-flow-uncommitted">
                        not committed
                      </span>
                    )}
                    {suggested === f.name && (
                      <span className="badge tone-wait" data-testid="task-flow-suggested">
                        suggested by skill
                      </span>
                    )}
                  </span>
                  <span className="skill-card-desc">{f.description}</span>
                </button>
              ))}
            </div>
            {draft ? (
              <FlowEditor flow={draft} onChange={editDraft} onDiscard={() => { setDraft(undefined); setFlowIssues([]); setSaveNote(undefined); }} onSave={() => void saveDraftAsFlow()} issues={issueMap} allowNoReview={allowNoReview} saveNote={saveNote} saving={saving} roster={roster.map((a) => a.name)} />
            ) : shownFlow ? (
              <>
                <FlowChain flow={shownFlow} issues={issueMap} />
                <div>
                  <button type="button" className="btn small" data-testid="flow-customize" onClick={() => void customize(shownFlow.name)}>
                    Customize
                  </button>
                </div>
              </>
            ) : (
              <p className="hint" data-testid="flow-auto-note">
                {suggested ? `The skill suggests the "${suggested}" flow; with Auto the Decider can still choose another.` : 'Steps are shown once you pick a flow.'}
              </p>
            )}
            {notCommitted.length > 0 && (
              <div className="alert alert-wait" role="status" data-testid="flow-uncommitted">
                {notCommitted.map((w) => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            )}
            {(draft || shownFlow) && <FlowAgents steps={draft ? draft.steps : shownFlow!.steps} roster={roster} error={rosterLoad.error} />}
            <RosterList roster={roster} />
            {issueMap.general.length > 0 && (
              <div className="alert alert-bad" role="alert" data-testid="flow-issues">
                {issueMap.general.map((m) => (
                  <div key={m}>{m}</div>
                ))}
              </div>
            )}
          </fieldset>

          <fieldset className="stack" data-testid="task-agents">
            <legend>Agents</legend>
            <p className="hint">Empty fields follow the chosen skill, then Settings. The line under each agent shows what will actually run and where each value comes from.</p>
            {(['implementer', 'reviewer'] as const).map((role) => (
              <AgentRow key={role} role={role} choice={agents[role]} onChange={(c) => setAgent(role, c)} preview={previews[role]} check={checks[role]} models={modelList.data ?? []} serverBlock={serverBlock?.role === role ? serverBlock : undefined} />
            ))}
          </fieldset>

          <CoordinatorOption enabled={!!settings.data?.coordinatorEnabled} checked={coordinator} onChange={setCoordinator} />

          <label>
            <span>Description</span>
            <textarea
              data-testid="task-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={6}
              placeholder="Describe what Claude should build or fix."
              required
            />
          </label>

          <fieldset className="checks" data-testid="task-approvals-fieldset">
            <legend>{asCoordinator ? 'Approvals of the sessions of this epic' : 'Approvals'}</legend>
            {asCoordinator && (
              <p className="muted small" data-testid="task-approvals-epic-note">
                The coordinator itself always waits for you: each proposal needs your approval. These two are the starting setting of the sessions it creates. You can choose per session when you approve a split, and change it later on the epic or on a session.
              </p>
            )}
            <label className="check">
              <input data-testid="task-approve-plan" type="checkbox" checked={approvePlan} onChange={(e) => setApprovePlan(e.target.checked)} />
              <span>
                {asCoordinator ? 'Ask me to approve the plan of each session' : 'Ask me to approve the plan'}
                <small>Pause after planning, before any code is written.</small>
              </span>
            </label>
            <label className="check">
              <input data-testid="task-approve-pr" type="checkbox" checked={approvePR} onChange={(e) => setApprovePR(e.target.checked)} />
              <span>
                {asCoordinator ? 'Ask me to approve the pull request of each session' : 'Ask me to approve the pull request'}
                <small>Pause once all gates and the review pass, before pushing.</small>
              </span>
            </label>
          </fieldset>

          <ErrorNote error={error} />
          <div>
            <button className="btn primary" type="submit" disabled={!canSubmit({ hasProject: !!selected, description, busy }, checks) || !!serverBlock || draftInvalid || !!budget.error} data-testid="task-submit">
              Create session
            </button>
          </div>
        </form>
      )}
    </Page>
  );
}
