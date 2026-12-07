import { useEffect, useState, type ReactNode } from 'react';
import { Empty, ErrorNote, Page } from '../components';
import { useLoad } from '../hooks';
import { ApiError, api } from '../lib/api';
import { modelsFor, type AgentChoice, type Role } from '../lib/models';
import {
  defaultFlowOptions,
  deleteWarning,
  emptyForm,
  emptyGate,
  formDirty,
  formFromSkill,
  formToBody,
  gateHasIssue,
  issuesOf,
  KIND_LABEL,
  mapIssues,
  nameError,
  readOnly,
  skillEffortChoices,
  statsText,
  type GateRow,
  type MappedIssues,
  type SkillForm,
  type Tri,
} from '../lib/skillForm';
import { bodyToYaml, duplicateName, yamlIssueLines } from '../lib/skillYaml';
import type { DryRunResult, ModelView, SkillDetail, SkillInfo } from '../lib/types';

const NO_ISSUES: MappedIssues = { byField: {}, general: [] };
const NEW = '__new__';

/** One labelled input; `error` is the server (or client) message of this field and paints the input red. */
function Field({ k, label, error, hint, className, children }: { k: string; label: string; error?: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <label className={className}>
      <span>{label}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
      {error && (
        <span className="field-error" role="alert" data-testid={`skill-error-${k}`}>
          {error}
        </span>
      )}
    </label>
  );
}

function TriSelect({ k, label, value, onChange, error, hint }: { k: string; label: string; value: Tri; onChange: (v: Tri) => void; error?: string; hint?: string }) {
  return (
    <Field k={k} label={label} error={error} hint={hint} className="narrow">
      <select data-testid={`skill-field-${k}`} aria-invalid={!!error} value={value} onChange={(e) => onChange(e.target.value as Tri)}>
        <option value="">Not set</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    </Field>
  );
}

function AgentFields({ role, choice, onChange, models, issues }: { role: Role; choice: AgentChoice; onChange: (c: AgentChoice) => void; models: ModelView[]; issues: Record<string, string> }) {
  const k = `agents.${role}`;
  const provider = role === 'implementer' ? 'claude' : choice.provider;
  const suggestions = provider ? modelsFor(models, provider) : models;
  return (
    <div className="stack" data-testid={`skill-agent-${role}`} style={{ gap: 8 }}>
      <strong className="small">{role === 'implementer' ? 'Implementer (always Claude)' : 'Reviewer'}</strong>
      <div className="form-row">
        {role === 'reviewer' && (
          <Field k={`${k}.provider`} label="Provider" error={issues[`${k}.provider`]} className="narrow">
            <select data-testid={`skill-field-${k}.provider`} aria-invalid={!!issues[`${k}.provider`]} value={choice.provider} onChange={(e) => onChange({ ...choice, provider: e.target.value, effort: '' })}>
              <option value="">Follow Settings</option>
              <option value="claude">Claude</option>
              <option value="codex">Codex</option>
            </select>
          </Field>
        )}
        <Field k={`${k}.model`} label="Model" error={issues[`${k}.model`]} className="grow">
          <input data-testid={`skill-field-${k}.model`} aria-invalid={!!issues[`${k}.model`]} type="text" className="mono" list={`skill-models-${role}`} spellCheck={false} value={choice.model} onChange={(e) => onChange({ ...choice, model: e.target.value })} placeholder="follow Settings" />
          <datalist id={`skill-models-${role}`}>
            {suggestions.map((m) => (
              <option key={`${m.provider}:${m.model}`} value={m.model} />
            ))}
          </datalist>
        </Field>
        <Field k={`${k}.effort`} label="Effort" error={issues[`${k}.effort`]} className="narrow">
          <select data-testid={`skill-field-${k}.effort`} aria-invalid={!!issues[`${k}.effort`]} value={choice.effort} onChange={(e) => onChange({ ...choice, effort: e.target.value })}>
            <option value="">Follow Settings</option>
            {skillEffortChoices(role, provider).map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {issues[k] && (
        <span className="field-error" role="alert" data-testid={`skill-error-${k}`}>
          {issues[k]}
        </span>
      )}
    </div>
  );
}

function GateEditor({ rows, onChange, issues }: { rows: GateRow[]; onChange: (r: GateRow[]) => void; issues: Record<string, string> }) {
  const set = (i: number, patch: Partial<GateRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="stack" style={{ gap: 8 }} data-testid="skill-gates">
      <p className="hint" style={{ margin: 0 }}>
        Run as extra quick gates in G1, after the project's own. Exit code 0 = pass.
      </p>
      {rows.map((g, i) => (
        <div className="skill-gate" key={i} data-testid="skill-gate" data-invalid={gateHasIssue(issues, i)}>
          <div className="form-row">
            <Field k={`extraGates.${i}.name`} label="Name" error={issues[`extraGates.${i}.name`]} className="narrow">
              <input data-testid={`skill-field-extraGates.${i}.name`} aria-invalid={!!issues[`extraGates.${i}.name`]} value={g.name} onChange={(e) => set(i, { name: e.target.value })} />
            </Field>
            <Field k={`extraGates.${i}.run`} label="Run" error={issues[`extraGates.${i}.run`]} className="grow">
              <input data-testid={`skill-field-extraGates.${i}.run`} aria-invalid={!!issues[`extraGates.${i}.run`]} className="mono" spellCheck={false} value={g.run} onChange={(e) => set(i, { run: e.target.value })} placeholder="pnpm lint:docs" />
            </Field>
            <Field k={`extraGates.${i}.runtime`} label="Runtime" error={issues[`extraGates.${i}.runtime`]} className="narrow">
              <select data-testid={`skill-field-extraGates.${i}.runtime`} aria-invalid={!!issues[`extraGates.${i}.runtime`]} value={g.runtime} onChange={(e) => set(i, { runtime: e.target.value })}>
                <option value="">shell</option>
                <option value="python">python</option>
                <option value="node">node</option>
                <option value="binary">binary</option>
              </select>
            </Field>
            <Field k={`extraGates.${i}.timeout`} label="Timeout (s)" error={issues[`extraGates.${i}.timeout`]} className="narrow">
              <input data-testid={`skill-field-extraGates.${i}.timeout`} aria-invalid={!!issues[`extraGates.${i}.timeout`]} inputMode="numeric" value={g.timeout} onChange={(e) => set(i, { timeout: e.target.value })} />
            </Field>
            <button type="button" className="btn small" data-testid="skill-gate-remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
          {issues[`extraGates.${i}`] && (
            <span className="field-error" role="alert" data-testid={`skill-error-extraGates.${i}`}>
              {issues[`extraGates.${i}`]}
            </span>
          )}
          {Object.keys(g.extra).length > 0 && <span className="muted small">Also set in YAML: {Object.keys(g.extra).join(', ')} (kept as is).</span>}
        </div>
      ))}
      <div>
        <button type="button" className="btn small" data-testid="skill-gate-add" onClick={() => onChange([...rows, emptyGate()])}>
          + Add gate
        </button>
      </div>
      {issues.extraGates && (
        <span className="field-error" role="alert" data-testid="skill-error-extraGates">
          {issues.extraGates}
        </span>
      )}
    </div>
  );
}

interface EditorProps {
  /** Skill to edit, or null for a new one. */
  name: string | null;
  projectId?: string;
  models: ModelView[];
  /** Names in the list, to pick a free name for a copy. */
  existingNames: string[];
  /** The editor reports unsaved changes so the page can ask before leaving. */
  onDirty: (dirty: boolean) => void;
  onChanged: (selectName: string | null) => void;
}

function SkillEditor({ name, projectId, models, existingNames, onDirty, onChanged }: EditorProps) {
  const isNew = name === null;
  const [loadedForm, setLoadedForm] = useState<SkillForm>(emptyForm());
  const [form, setFormState] = useState<SkillForm>(emptyForm());
  const [detail, setDetail] = useState<SkillDetail>();
  const [issues, setIssues] = useState<MappedIssues>(NO_ISSUES);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saved, setSaved] = useState(false);
  // B-037: one state, two views. The YAML view edits `yamlText`; the form is not touched until a save returns the skill.
  const [mode, setMode] = useState<'form' | 'yaml'>('form');
  const [yamlText, setYamlText] = useState('');
  /** The text the YAML view started with (the file as saved, or what the unsaved form would write). */
  const [yamlBase, setYamlBase] = useState('');
  const [loadedYaml, setLoadedYaml] = useState('');
  const [yamlErrors, setYamlErrors] = useState<string[]>([]);
  const [dupName, setDupName] = useState<string>();
  const [dupError, setDupError] = useState<string>();
  const [dryOpen, setDryOpen] = useState(false);
  const [dryTask, setDryTask] = useState('');
  const [dryResult, setDryResult] = useState<DryRunResult>();
  const [dryError, setDryError] = useState<string>();

  // B-074: the flows a skill's default can name (this repository's, then global ones).
  const flowsLoad = useLoad(() => api.flows(projectId), [projectId]);
  const flowNames = (flowsLoad.data?.flows ?? []).map((f) => f.name);

  const loading = useLoad(
    async () => {
      if (isNew) return undefined;
      const r = await api.skill(name, projectId);
      setDetail(r.skill);
      const f = formFromSkill(r.skill);
      setLoadedForm(f);
      setFormState(f);
      setLoadedYaml(r.yaml);
      return r;
    },
    [name, projectId],
  );

  const ro = detail ? readOnly(detail) : false;
  const formIsDirty = !ro && formDirty(form, loadedForm);
  const yamlDirty = !ro && yamlText !== loadedYaml;
  const dirty = mode === 'yaml' ? yamlDirty : formIsDirty;
  const setForm = (patch: Partial<SkillForm>) => {
    setFormState((f) => ({ ...f, ...patch }));
    setSaved(false);
  };
  const yamlEdited = yamlText !== yamlBase;
  function openYaml() {
    const text = isNew || formIsDirty ? bodyToYaml(formToBody(form)) : loadedYaml;
    setYamlText(text);
    setYamlBase(text);
    setYamlErrors([]);
    setIssues(NO_ISSUES);
    setMode('yaml');
  }
  function openForm() {
    setYamlErrors([]);
    setMode('form');
  }
  const unsaved = dirty || (isNew && !!(form.name || form.description || (mode === 'yaml' && yamlEdited)));
  useEffect(() => onDirty(unsaved), [unsaved, onDirty]);
  const fieldError = (k: string) => issues.byField[k];

  const nameProblem = isNew && form.name ? nameError(form.name) : '';

  async function save() {
    setError(undefined);
    setIssues(NO_ISSUES);
    if (isNew) {
      const p = nameError(form.name);
      if (p) {
        setIssues({ byField: { name: p }, general: [] });
        return;
      }
    }
    setYamlErrors([]);
    setBusy(true);
    try {
      const yamlMode = mode === 'yaml';
      const body = yamlMode ? { yaml: yamlText } : formToBody(form);
      const r = isNew ? await api.createSkill({ name: form.name, ...body }) : await api.saveSkill(name, body);
      const f = formFromSkill(r.skill);
      setDetail(r.skill);
      setLoadedForm(f);
      setFormState(f);
      setLoadedYaml(r.yaml);
      if (yamlMode) {
        setYamlText(r.yaml);
        setYamlBase(r.yaml);
      }
      setSaved(true);
      onChanged(r.skill.name);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        const list = issuesOf(err.body);
        if (mode === 'yaml') {
          setYamlErrors(yamlIssueLines(list));
          setError(list.length === 0 ? err.message : undefined);
          return;
        }
        const m = mapIssues(list);
        setIssues(m);
        setError(Object.keys(m.byField).length === 0 && m.general.length === 0 ? err.message : m.general.length ? m.general.join('; ') : 'Fix the highlighted fields.');
      } else if (err instanceof ApiError && err.status === 409) {
        // POST: the name is taken; PUT: a project-only skill.
        if (isNew) setIssues({ byField: { name: err.message }, general: [] });
        else setError(err.message);
      } else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!detail) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.deleteSkill(detail.name);
      onChanged(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  }

  /** Duplicate: POST the saved definition under a new name (always to the global directory, Q9b). */
  async function duplicate() {
    if (!detail || dupName === undefined) return;
    const p = nameError(dupName);
    if (p) return setDupError(p);
    setBusy(true);
    setDupError(undefined);
    try {
      const r = await api.createSkill({ name: dupName, ...formToBody(formFromSkill(detail)) });
      setDupName(undefined);
      onChanged(r.skill.name);
    } catch (err) {
      setDupError(err instanceof ApiError && err.status === 400 ? yamlIssueLines(issuesOf(err.body)).join('; ') || err.message : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function dryRun() {
    if (!detail) return;
    setBusy(true);
    setDryError(undefined);
    try {
      setDryResult(await api.dryRun(detail.name, dryTask.trim(), projectId));
    } catch (err) {
      setDryResult(undefined);
      setDryError(err instanceof ApiError && err.status === 400 ? yamlIssueLines(issuesOf(err.body)).join('; ') || err.message : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!isNew && loading.loading && !detail) return <div className="card muted">Loading…</div>;
  if (!isNew && loading.error && !detail) return <ErrorNote error={loading.error} />;

  return (
    <div className="card stack" data-testid="skill-editor" data-skill={isNew ? '' : name} data-readonly={ro}>
      <div className="skill-editor-head">
        <h2 data-testid="skill-editor-title">{isNew ? 'New skill' : name}</h2>
        {detail && (
          <>
            <span className="badge tone-idle" data-testid="skill-source">
              {detail.source}
            </span>
            <span className={`badge tone-${detail.kind === 'draft' ? 'wait' : 'idle'}`} data-testid="skill-kind">
              {KIND_LABEL[detail.kind]}
            </span>
          </>
        )}
        {unsaved ? (
          <span className="badge tone-wait" data-testid="skill-unsaved">
            Unsaved changes
          </span>
        ) : (
          saved && (
            <span className="badge tone-ok" data-testid="skill-saved">
              Saved
            </span>
          )
        )}
      </div>

      {ro && (
        <div className="alert alert-wait" data-testid="skill-readonly-note">
          This skill comes from the repository ({`.aidev/skills`}) and is read-only here. Edit the file in the repo.
        </div>
      )}

      <div className="row" role="tablist" aria-label="Editor view" style={{ gap: 6 }}>
        <button type="button" role="tab" aria-selected={mode === 'form'} className={`btn small${mode === 'form' ? ' primary' : ''}`} data-testid="skill-mode-form" disabled={mode === 'yaml' && yamlEdited} title={mode === 'yaml' && yamlEdited ? 'Save the YAML first, or discard its changes' : undefined} onClick={openForm}>
          Form
        </button>
        <button type="button" role="tab" aria-selected={mode === 'yaml'} className={`btn small${mode === 'yaml' ? ' primary' : ''}`} data-testid="skill-mode-yaml" onClick={mode === 'yaml' ? undefined : openYaml}>
          YAML
        </button>
        {mode === 'yaml' && yamlEdited && (
          <button type="button" className="btn small" data-testid="skill-yaml-reset" onClick={() => setYamlText(yamlBase)}>
            Discard YAML changes
          </button>
        )}
      </div>

      {mode === 'yaml' && (
        <div className="stack" data-testid="skill-yaml-panel" style={{ gap: 8 }}>
          {isNew && (
            <Field k="name" label="Name" error={fieldError('name') ?? (nameProblem || undefined)} hint="Lowercase letters, digits and hyphens; this is the folder name and cannot change later.">
              <input data-testid="skill-field-name" aria-invalid={!!(fieldError('name') ?? nameProblem)} className="mono" spellCheck={false} value={form.name} onChange={(e) => setForm({ name: e.target.value })} placeholder="write-docs" />
            </Field>
          )}
          <label>
            <span>skill.yaml</span>
            <textarea data-testid="skill-yaml" className="mono skill-yaml" spellCheck={false} aria-invalid={yamlErrors.length > 0} readOnly={ro} value={yamlText} onChange={(e) => (setYamlText(e.target.value), setSaved(false))} />
          </label>
          <p className="hint" style={{ margin: 0 }}>
            The same skill as the form shows. Saving checks it with the server's schema; comments are kept only while you edit the saved file.
          </p>
          {yamlErrors.length > 0 && (
            <div className="alert alert-bad" role="alert" data-testid="skill-yaml-error">
              {yamlErrors.map((l) => (
                <div key={l}>{l}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'form' && <fieldset className="skill-section" disabled={ro || busy} style={{ border: 'none', padding: 0 }}>
        <div className="stack">
          {isNew && (
            <Field k="name" label="Name" error={fieldError('name') ?? (nameProblem || undefined)} hint="Lowercase letters, digits and hyphens; this is the folder name and cannot change later.">
              <input data-testid="skill-field-name" aria-invalid={!!(fieldError('name') ?? nameProblem)} className="mono" spellCheck={false} value={form.name} onChange={(e) => setForm({ name: e.target.value })} placeholder="write-docs" />
            </Field>
          )}
          <Field k="description" label="Description" error={fieldError('description')}>
            <input data-testid="skill-field-description" aria-invalid={!!fieldError('description')} value={form.description} onChange={(e) => setForm({ description: e.target.value })} />
          </Field>
          <Field k="whenToUse" label="When to use" error={fieldError('whenToUse')} hint="What Auto-pick reads to decide on this skill (replaces the description there). Optional.">
            <textarea data-testid="skill-field-whenToUse" aria-invalid={!!fieldError('whenToUse')} rows={2} value={form.whenToUse} onChange={(e) => setForm({ whenToUse: e.target.value })} />
          </Field>
          <label className="check">
            <input data-testid="skill-field-draft" type="checkbox" checked={form.draft} onChange={(e) => setForm({ draft: e.target.checked })} />
            <span>
              Draft
              <small>Auto-pick never chooses a draft skill; you can still pick it by hand.</small>
            </span>
          </label>
          <Field k="implementPrompt" label="Implement prompt" error={fieldError('implementPrompt')} hint="Added in front of the implementer's prompt.">
            <textarea data-testid="skill-field-implementPrompt" aria-invalid={!!fieldError('implementPrompt')} className="mono" rows={7} value={form.implementPrompt} onChange={(e) => setForm({ implementPrompt: e.target.value })} />
          </Field>
          <Field k="reviewCriteria" label="Review criteria" error={fieldError('reviewCriteria')} hint="Added to the reviewer's prompt.">
            <textarea data-testid="skill-field-reviewCriteria" aria-invalid={!!fieldError('reviewCriteria')} className="mono" rows={5} value={form.reviewCriteria} onChange={(e) => setForm({ reviewCriteria: e.target.value })} />
          </Field>
          <Field k="outputFormat" label="Output format" error={fieldError('outputFormat')} hint="Optional; only added to the implementer's prompt.">
            <textarea data-testid="skill-field-outputFormat" aria-invalid={!!fieldError('outputFormat')} className="mono" rows={2} value={form.outputFormat} onChange={(e) => setForm({ outputFormat: e.target.value })} />
          </Field>
        </div>

        <fieldset className="skill-section" data-testid="skill-section-agents" style={{ marginTop: 16 }}>
          <legend>Default agents</legend>
          <p className="hint" style={{ margin: 0 }}>
            Used when the session does not choose its own; they win over Settings. A model set for one provider is ignored if another one runs.
          </p>
          {(['implementer', 'reviewer'] as const).map((role) => (
            <AgentFields key={role} role={role} choice={form.agents[role]} onChange={(c) => setForm({ agents: { ...form.agents, [role]: c } })} models={models} issues={issues.byField} />
          ))}
        </fieldset>

        <fieldset className="skill-section" data-testid="skill-section-gates" style={{ marginTop: 16 }}>
          <legend>Extra gates</legend>
          <GateEditor rows={form.extraGates} onChange={(r) => setForm({ extraGates: r })} issues={issues.byField} />
        </fieldset>

        <fieldset className="skill-section" data-testid="skill-section-limits" style={{ marginTop: 16 }}>
          <legend>Tools &amp; limits</legend>
          <div className="form-row">
            <Field k="maxIterations" label="Max iterations" error={fieldError('maxIterations')} hint="1 to 50" className="narrow">
              <input data-testid="skill-field-maxIterations" aria-invalid={!!fieldError('maxIterations')} inputMode="numeric" value={form.maxIterations} onChange={(e) => setForm({ maxIterations: e.target.value })} placeholder="default" />
            </Field>
            <Field k="budgetCap" label="Token budget" error={fieldError('budgetCap')} hint="Budget tokens per session (cache reads count 0.1, output 5), e.g. 500k. Empty = no cap." className="narrow">
              <input data-testid="skill-field-budgetCap" aria-invalid={!!fieldError('budgetCap')} value={form.budgetCap} onChange={(e) => setForm({ budgetCap: e.target.value })} placeholder="none" />
            </Field>
            <Field k="defaultFlow" label="Default flow" error={fieldError('defaultFlow')} hint="Used when the Decider has no better pick.">
              <select data-testid="skill-field-defaultFlow" aria-invalid={!!fieldError('defaultFlow')} value={form.defaultFlow} onChange={(e) => setForm({ defaultFlow: e.target.value })}>
                {defaultFlowOptions(flowNames, form.defaultFlow).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </Field>
            <TriSelect k="approvals.plan" label="Approve plan" value={form.approvePlan} onChange={(v) => setForm({ approvePlan: v })} error={fieldError('approvals.plan')} />
            <TriSelect k="approvals.pr" label="Approve PR" value={form.approvePR} onChange={(v) => setForm({ approvePR: v })} error={fieldError('approvals.pr')} />
            <TriSelect k="tools.bash" label="Allow Bash" value={form.bash} onChange={(v) => setForm({ bash: v })} error={fieldError('tools.bash')} />
          </div>
          <Field k="tools.writeAllow" label="Write allow list" error={fieldError('tools.writeAllow')} hint="One path glob per line. Stored for now; not enforced yet.">
            <textarea data-testid="skill-field-tools.writeAllow" aria-invalid={!!fieldError('tools.writeAllow')} className="mono" rows={3} spellCheck={false} value={form.writeAllow} onChange={(e) => setForm({ writeAllow: e.target.value })} placeholder={'docs/**\nREADME.md'} />
          </Field>
          <p className="hint" style={{ margin: 0 }}>
            Approvals apply only when the skill is picked by hand; they pre-fill the New session form.
          </p>
        </fieldset>
      </fieldset>}

      {issues.general.length > 0 && (
        <div className="alert alert-bad" role="alert" data-testid="skill-general-error">
          {issues.general.map((g) => (
            <div key={g}>{g}</div>
          ))}
        </div>
      )}
      <ErrorNote error={error} />

      {confirmDelete && detail && (
        <div className="alert alert-bad" data-testid="skill-delete-confirm">
          <p style={{ margin: '0 0 8px' }} data-testid="skill-delete-warning">
            {deleteWarning(detail)}
          </p>
          <div className="btn-row">
            <button type="button" className="btn danger" data-testid="skill-delete-yes" disabled={busy} onClick={remove}>
              Delete
            </button>
            <button type="button" className="btn" data-testid="skill-delete-no" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="btn-row">
        {!ro && (
          <button type="button" className="btn primary" data-testid="skill-save" disabled={busy || (!isNew && !dirty)} onClick={save}>
            {isNew ? 'Create skill' : 'Save'}
          </button>
        )}
        {!isNew && (
          <button type="button" className="btn" data-testid="skill-duplicate" disabled={busy} title="Copy the saved skill to a new global skill" onClick={() => setDupName(duplicateName(detail!.name, existingNames))}>
            Duplicate
          </button>
        )}
        {!isNew && (
          <button type="button" className="btn" data-testid="skill-dryrun" disabled={busy} aria-pressed={dryOpen} onClick={() => setDryOpen((o) => !o)}>
            Dry-run
          </button>
        )}
        {!isNew && !ro && (
          <button type="button" className="btn danger" data-testid="skill-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        )}
      </div>

      {dupName !== undefined && (
        <div className="stack alert alert-wait" data-testid="skill-duplicate-panel" style={{ gap: 8 }}>
          <Field k="duplicate" label="Name of the copy" error={dupError}>
            <input data-testid="skill-duplicate-name" aria-invalid={!!dupError} className="mono" spellCheck={false} value={dupName} onChange={(e) => setDupName(e.target.value)} />
          </Field>
          <div className="btn-row">
            <button type="button" className="btn primary" data-testid="skill-duplicate-confirm" disabled={busy} onClick={duplicate}>
              Create copy
            </button>
            <button type="button" className="btn" data-testid="skill-duplicate-cancel" onClick={() => (setDupName(undefined), setDupError(undefined))}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {dryOpen && !isNew && (
        <div className="stack" data-testid="skill-dryrun-panel" style={{ gap: 8 }}>
          <p className="hint" style={{ margin: 0 }}>
            Shows the prompts a session would send with the saved skill. No agent is called. The plan and the diff are placeholders.
          </p>
          <Field k="dryrun" label="Task description">
            <textarea data-testid="skill-dryrun-task" rows={3} value={dryTask} onChange={(e) => setDryTask(e.target.value)} placeholder="Describe a task to preview" />
          </Field>
          <div>
            <button type="button" className="btn primary" data-testid="skill-dryrun-run" disabled={busy || !dryTask.trim()} onClick={dryRun}>
              Build prompts
            </button>
          </div>
          <ErrorNote error={dryError} />
          {dryResult && (
            <div className="skill-prompts" data-testid="skill-dryrun-result">
              {(['plan', 'implement', 'review'] as const).map((k) => (
                <details key={k} open>
                  <summary>{k === 'plan' ? 'Plan prompt' : k === 'implement' ? 'Implement prompt (round 1)' : 'Review prompt (round 1)'}</summary>
                  <pre className="pre" data-testid={`skill-dryrun-${k}`}>
                    {dryResult.prompts[k]}
                  </pre>
                </details>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SkillsPage() {
  const projects = useLoad(() => api.projects());
  const [projectId, setProjectId] = useState('');
  const list = useLoad(() => api.skills(projectId || undefined), [projectId]);
  const models = useLoad(() => api.models());
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  /** Bumped when the user moves to another skill; saving keeps the editor (and its "Saved" note) mounted. */
  const [editorKey, setEditorKey] = useState(0);

  const skills: SkillInfo[] = list.data?.skills ?? [];
  const go = (next: string | null) => {
    if (dirty && !window.confirm('You have unsaved changes in this skill. Discard them?')) return;
    setDirty(false);
    setEditorKey((k) => k + 1);
    setSelected(next);
  };

  return (
    <Page
      title="Skills"
      actions={
        <button type="button" className="btn primary" data-testid="skill-new" onClick={() => go(NEW)}>
          + New skill
        </button>
      }
    >
      <div className="row small" style={{ marginBottom: 12 }}>
        <label className="inline-check" style={{ flexDirection: 'row', alignItems: 'center' }}>
          <span className="muted">Also show skills of</span>
          <select data-testid="skills-project" value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ width: 'auto' }}>
            <option value="">no repository (global only)</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorNote error={list.error} />
      {list.data && list.data.warnings.length > 0 && (
        <div className="alert alert-wait" data-testid="skills-warnings">
          {list.data.warnings.map((w, i) => (
            <div key={i}>
              {w.name}: {w.message}
            </div>
          ))}
        </div>
      )}
      <div className="skills-layout">
        <div>
          {list.data && skills.length === 0 && <Empty>No skills yet. Create one with “New skill”.</Empty>}
          <ul className="skill-list" data-testid="skill-list">
            {skills.map((s) => (
              <li key={`${s.source}:${s.name}`}>
                <button type="button" className={`skill-item${selected === s.name ? ' is-selected' : ''}`} data-testid="skill-item" data-name={s.name} data-source={s.source} data-kind={s.kind} onClick={() => go(s.name)}>
                  <span className="skill-item-head">
                    <span className="skill-item-name">{s.name}</span>
                    <span className="badge tone-idle">{s.source}</span>
                    <span className={`badge tone-${s.kind === 'draft' ? 'wait' : 'idle'}`}>{KIND_LABEL[s.kind]}</span>
                  </span>
                  <span className="skill-item-desc">{s.whenToUse ?? s.description}</span>
                  <span className="skill-item-stats" data-testid="skill-stats">
                    {statsText(s.stats)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div>
          {selected === null ? (
            <div className="empty" data-testid="skill-none">
              Pick a skill on the left, or create a new one.
            </div>
          ) : (
            <SkillEditor
              key={`${editorKey}:${projectId}`}
              name={selected === NEW ? null : selected}
              projectId={projectId || undefined}
              models={models.data ?? []}
              existingNames={skills.map((s) => s.name)}
              onDirty={setDirty}
              onChanged={(n) => {
                list.reload();
                setDirty(false);
                setSelected(n);
              }}
            />
          )}
        </div>
      </div>
    </Page>
  );
}
