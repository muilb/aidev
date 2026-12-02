import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  FLOW_STEP_KINDS,
  INTERNAL_GATE_STAGE,
  KIND_LABEL,
  isWriteKind,
  addStep,
  changeKind,
  gateRefName,
  gatesFromText,
  gatesToText,
  agentOptions,
  hasAgentField,
  REVIEW_MERGES,
  setReviewMerge,
  setStepAgent,
  toggleReviewAgent,
  moveStep,
  needsNoReviewSwitch,
  onFailOptions,
  patchStep,
  removeStep,
  withoutReview,
  type FlowDraft,
  type FlowStepFull,
  type FlowStepKind,
  type IssueMap,
  type ReviewMerge,
} from '../lib/flow';
import { MERGE_LABEL } from '../lib/agents';

/** A text field that holds a list; keeps what is typed (a trailing comma) while the list itself is what the flow stores. */
function ListInput<T>({ testid, value, toText, fromText, onChange, placeholder }: { testid: string; value: T | undefined; toText: (v: T | undefined) => string; fromText: (t: string) => T; onChange: (v: T) => void; placeholder?: string }) {
  const external = toText(value);
  const [text, setText] = useState(external);
  useEffect(() => {
    if (toText(fromText(text)) !== external) setText(external);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [external]);
  return (
    <input
      data-testid={testid}
      type="text"
      className="mono"
      spellCheck={false}
      value={text}
      placeholder={placeholder}
      onChange={(e) => {
        setText(e.target.value);
        onChange(fromText(e.target.value));
      }}
    />
  );
}

const globsToText = (g: string[] | undefined) => (g ?? []).join(', ');
const globsFromText = (t: string) => t.split(',').map((x) => x.trim()).filter(Boolean);

function StepRow({ flow, index, issues, onChange, roster }: { flow: FlowDraft; index: number; issues: string[]; onChange: (f: FlowDraft) => void; roster: readonly string[] }) {
  const s = flow.steps[index]!;
  const patch = (p: Partial<FlowStepFull>) => onChange(patchStep(flow, index, p));
  const internal = s.kind === 'gate' ? (s.gates ?? []).map(gateRefName).find((n) => Object.hasOwn(INTERNAL_GATE_STAGE, n)) : undefined;
  return (
    <li className="card stack flow-edit-step" data-testid="flow-edit-step" data-step-id={s.id} data-kind={s.kind} data-invalid={issues.length > 0}>
      <div className="form-row">
        <span className="badge tone-idle">{index + 1}</span>
        <label>
          <span>Kind</span>
          <select data-testid="flow-edit-kind" value={s.kind} onChange={(e) => onChange(changeKind(flow, index, e.target.value as FlowStepKind))}>
            {FLOW_STEP_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Step id</span>
          <input data-testid="flow-edit-id" type="text" className="mono" spellCheck={false} value={s.id} onChange={(e) => patch({ id: e.target.value })} />
        </label>
        <div className="row" style={{ marginLeft: 'auto' }}>
          <button type="button" className="btn small" data-testid="flow-edit-up" aria-label={`Move ${s.id} up`} disabled={index === 0} onClick={() => onChange(moveStep(flow, index, -1))}>
            ↑
          </button>
          <button type="button" className="btn small" data-testid="flow-edit-down" aria-label={`Move ${s.id} down`} disabled={index === flow.steps.length - 1} onClick={() => onChange(moveStep(flow, index, 1))}>
            ↓
          </button>
          <button type="button" className="btn small" data-testid="flow-edit-remove" aria-label={`Remove ${s.id}`} onClick={() => onChange(removeStep(flow, index))}>
            Remove
          </button>
        </div>
      </div>
      {s.kind === 'gate' && (
        <div className="form-row">
          <label className="grow">
            <span>Gates (comma separated; inline built-in as name=builtin/x)</span>
            <ListInput testid="flow-edit-gates" value={s.gates} toText={gatesToText} fromText={(t) => gatesFromText(t, s.gates)} onChange={(g) => patch({ gates: g })} placeholder="quick, integrity" />
          </label>
          <label className="narrow">
            <span>Stage</span>
            <select data-testid="flow-edit-stage" value={internal ? '' : (s.stage ?? 'g1')} disabled={!!internal} onChange={(e) => patch({ stage: e.target.value as 'g1' | 'g2' })}>
              {internal && <option value="">{INTERNAL_GATE_STAGE[internal]} (fixed)</option>}
              <option value="g1">g1</option>
              <option value="g2">g2</option>
            </select>
          </label>
        </div>
      )}
      {s.kind === 'approval' && (
        <label className="narrow">
          <span>Approval point</span>
          <select data-testid="flow-edit-point" value={s.point ?? 'pr'} onChange={(e) => patch({ point: e.target.value as 'plan' | 'pr' })}>
            <option value="plan">plan</option>
            <option value="pr">pr</option>
          </select>
        </label>
      )}
      {(s.kind === 'gate' || s.kind === 'review') && (
        <label className="narrow">
          <span>On failure</span>
          <select data-testid="flow-edit-onfail" value={s.on_fail ?? 'fail'} onChange={(e) => patch({ on_fail: e.target.value })}>
            {onFailOptions(flow, index).map((o) => (
              <option key={o} value={o}>
                {o === 'fail' ? 'fail (end the task)' : `back to ${o}`}
              </option>
            ))}
            {s.on_fail && !onFailOptions(flow, index).includes(s.on_fail) && <option value={s.on_fail}>{s.on_fail} (not an earlier step)</option>}
          </select>
        </label>
      )}
      {hasAgentField(s.kind) && (
        <label className="narrow">
          <span>Agent</span>
          <select data-testid="flow-edit-agent" value={s.agent ?? ''} onChange={(e) => onChange(setStepAgent(flow, index, e.target.value || undefined))}>
            <option value="">{s.kind === 'review' ? (s.agents ? '(several reviewers below)' : 'default reviewer') : 'default implementer'}</option>
            {agentOptions(roster, s.agent ? [s.agent] : []).map((o) => (
              <option key={o.name} value={o.name}>
                {o.name}
                {o.known ? '' : ' (not in roster)'}
              </option>
            ))}
          </select>
        </label>
      )}
      {s.kind === 'review' && (
        <fieldset className="stack" data-testid="flow-edit-reviewers">
          <legend>Several reviewers (instead of one agent)</legend>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {agentOptions(roster, s.agents ?? []).map((o) => (
              <label key={o.name} className="check">
                <input type="checkbox" data-testid="flow-edit-reviewer" data-agent={o.name} checked={(s.agents ?? []).includes(o.name)} onChange={(e) => onChange(toggleReviewAgent(flow, index, o.name, e.target.checked))} />
                <span>
                  {o.name}
                  {o.known ? '' : ' (not in roster)'}
                </span>
              </label>
            ))}
          </div>
          {s.agents && (
            <label className="narrow">
              <span>Merge</span>
              <select data-testid="flow-edit-merge" value={s.merge ?? ''} onChange={(e) => onChange(setReviewMerge(flow, index, (e.target.value || undefined) as ReviewMerge | undefined))}>
                <option value="">all-pass ({MERGE_LABEL['all-pass']})</option>
                {REVIEW_MERGES.filter((m) => m !== 'all-pass').map((m) => (
                  <option key={m} value={m}>
                    {m} ({MERGE_LABEL[m]})
                  </option>
                ))}
              </select>
            </label>
          )}
        </fieldset>
      )}
      {isWriteKind(s.kind) && (
        <div className="stack">
          <label>
            <span>Allowed write globs (comma separated, empty = unrestricted)</span>
            <ListInput testid="flow-edit-allow-write" value={s.allow_write} toText={globsToText} fromText={globsFromText} onChange={(g) => patch({ allow_write: g.length > 0 ? g : undefined })} placeholder="src/**, docs/**" />
          </label>
          <label>
            <span>Extra prompt for this step</span>
            <textarea data-testid="flow-edit-prompt" rows={2} value={s.prompt ?? ''} onChange={(e) => patch({ prompt: e.target.value === '' ? undefined : e.target.value })} />
          </label>
        </div>
      )}
      {issues.map((m) => (
        <div key={m} className="flow-chip-issue" role="alert" data-testid="flow-step-issue">
          {m}
        </div>
      ))}
    </li>
  );
}

export interface FlowEditorProps {
  flow: FlowDraft;
  onChange: (f: FlowDraft) => void;
  onDiscard: () => void;
  onSave: () => void;
  issues: IssueMap;
  /** Settings `allowFlowsWithoutReview`. */
  allowNoReview: boolean;
  saveNote?: { ok: boolean; text: string };
  saving: boolean;
  /** Agent names of the roster (B-070) the agent pickers offer. */
  roster?: readonly string[];
}

/** Edit a copy of a flow (B-056): steps up/down/add/remove, gates, on_fail, approvals. All the rules live in lib/flow.ts. */
export function FlowEditor({ flow, onChange, onDiscard, onSave, issues, allowNoReview, saveNote, saving, roster = [] }: FlowEditorProps) {
  const [kind, setKind] = useState<FlowStepKind>('gate');
  const hasReview = flow.steps.some((s) => s.kind === 'review');
  const noReviewBlocked = needsNoReviewSwitch(flow, allowNoReview);
  const invalid = issues.byStep.size > 0 || issues.general.length > 0;
  return (
    <div className="stack flow-editor" data-testid="flow-editor" data-valid={!invalid}>
      <div className="form-row">
        <label>
          <span>Flow name</span>
          <input data-testid="flow-edit-name" type="text" className="mono" spellCheck={false} value={flow.name} onChange={(e) => onChange({ ...flow, name: e.target.value })} />
        </label>
        <label className="grow">
          <span>Description</span>
          <input data-testid="flow-edit-description" type="text" value={flow.description} onChange={(e) => onChange({ ...flow, description: e.target.value })} />
        </label>
        <label className="narrow">
          <span>Max iterations</span>
          <input
            data-testid="flow-edit-max-iterations"
            type="number"
            min={1}
            value={flow.max_iterations ?? ''}
            placeholder="default"
            onChange={(e) => onChange({ ...flow, max_iterations: e.target.value === '' ? undefined : Number(e.target.value) })}
          />
        </label>
      </div>

      <div className="row" style={{ flexWrap: 'wrap' }}>
        <label className="check">
          <input
            data-testid="flow-edit-review-none"
            type="checkbox"
            checked={flow.review === 'none'}
            onChange={(e) => onChange(e.target.checked ? { ...flow, review: 'none' } : { ...flow, review: undefined })}
          />
          <span>
            No model review (<code>review: none</code>)
            <small>Needs the review steps (and the verdict gate) removed, and the Settings switch below.</small>
          </span>
        </label>
        {hasReview && (
          <button type="button" className="btn small" data-testid="flow-edit-remove-review" onClick={() => onChange(withoutReview(flow))}>
            Remove review (and verdict gate)
          </button>
        )}
      </div>
      {noReviewBlocked && (
        <div className="alert alert-wait" role="alert" data-testid="flow-edit-noreview-notice">
          A flow without a model review is off. Turn on &quot;Allow flows without a model review&quot; in <Link to="/settings" data-testid="flow-edit-settings-link">Settings</Link>, then come back (this draft stays here until you leave the page).
        </div>
      )}

      <ol className="stack plain" data-testid="flow-edit-steps">
        {flow.steps.map((s, i) => (
          <StepRow key={`${i}`} flow={flow} index={i} issues={issues.byStep.get(i) ?? []} onChange={onChange} roster={roster} />
        ))}
      </ol>
      {issues.general.length > 0 && (
        <div className="alert alert-bad" role="alert" data-testid="flow-edit-issues">
          {issues.general.map((m) => (
            <div key={m}>{m}</div>
          ))}
        </div>
      )}

      <div className="row" style={{ flexWrap: 'wrap' }}>
        <select data-testid="flow-edit-add-kind" aria-label="Kind of the new step" value={kind} onChange={(e) => setKind(e.target.value as FlowStepKind)}>
          {FLOW_STEP_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <button type="button" className="btn small" data-testid="flow-edit-add" onClick={() => onChange(addStep(flow, kind))}>
          Add step
        </button>
        <span className="grow" />
        <button type="button" className="btn small" data-testid="flow-edit-save-as" disabled={invalid || saving} onClick={onSave} title={invalid ? 'Fix the problems first' : 'Save to ~/.aidev/flows'}>
          Save as flow
        </button>
        <button type="button" className="btn small" data-testid="flow-edit-discard" onClick={onDiscard}>
          Discard changes
        </button>
      </div>
      {saveNote && (
        <div className={`alert ${saveNote.ok ? 'alert-ok' : 'alert-bad'}`} role="status" data-testid="flow-edit-save-note">
          {saveNote.text}
        </div>
      )}
      <p className="hint" data-testid="flow-edit-status">
        {invalid ? 'This flow has problems; the session cannot be created until they are fixed.' : 'This edited flow is valid and will be used for this session.'}
      </p>
    </div>
  );
}
