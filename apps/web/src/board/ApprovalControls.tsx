import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import {
  APPROVAL_FIELDS,
  FIELD_NAME,
  approvalsLabel,
  canChangeApproval,
  describeApprovalsError,
  describeEpicChange,
  epicFlag,
  groupState,
  setAllParts,
  setPart,
  splitApprovalsSummary,
  type ApprovalField,
  type Approvals,
  type EpicApprovalsTarget,
  type GroupState,
  type PartApprovals,
} from '../lib/approvals';
/* B-106 (D-177): the controls that choose which sessions ask the user to approve their plan / their PR.
   Logic lives in lib/approvals.ts. */

/** A checkbox that can show "some" (indeterminate); a click on a mixed one turns everything on. */
function TriCheck({ state, label, note, disabled, title, testid, onChange }: { state: GroupState; label: string; note?: string; disabled?: boolean; title?: string; testid: string; onChange: (value: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'mixed';
  }, [state]);
  return (
    <label className="approvals-check" title={title}>
      <input ref={ref} type="checkbox" data-testid={testid} data-state={state} checked={state === 'all'} disabled={disabled} onChange={() => onChange(state !== 'all')} />
      <span>
        {label}
        {note && <span className="muted"> ({note})</span>}
      </span>
    </label>
  );
}

/** In a split proposal: approvals of the sessions it creates, for all of them or per part. `defaults` = the epic's setting. */
export function SplitApprovals({ keys, parts, defaults, disabled, onChange }: { keys: readonly string[]; parts: PartApprovals; defaults: Approvals; disabled?: boolean; onChange: (next: PartApprovals) => void }) {
  const [perPart, setPerPart] = useState(false);
  const one = keys.length === 1;
  const of = (k: string) => parts[k] ?? defaults;
  return (
    <div className="approvals-pick" data-testid="split-approvals">
      <div className="approvals-pick-row">
        <span className="approvals-pick-label">Ask me to approve</span>
        {APPROVAL_FIELDS.map((f) => (
          <TriCheck
            key={f}
            testid={`split-approve-${f}`}
            state={groupState(keys.map((k) => of(k)[f]))}
            label={one ? `the ${FIELD_NAME[f]}` : `each ${FIELD_NAME[f]}`}
            disabled={disabled}
            onChange={(v) => onChange(setAllParts(parts, keys, f, v, defaults))}
          />
        ))}
        {!one && (
          <button type="button" className="btn small" aria-expanded={perPart} data-testid="split-approvals-toggle" onClick={() => setPerPart((v) => !v)}>
            {perPart ? 'Hide sessions' : 'Per session…'}
          </button>
        )}
      </div>
      {perPart && !one && (
        <table className="approvals-table small" data-testid="split-approvals-parts">
          <thead>
            <tr>
              <th scope="col">Session</th>
              {APPROVAL_FIELDS.map((f) => (
                <th key={f} scope="col">
                  {FIELD_NAME[f]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k} data-part={k}>
                <th scope="row" className="mono">
                  {k}
                </th>
                {APPROVAL_FIELDS.map((f) => (
                  <td key={f}>
                    <input
                      type="checkbox"
                      data-testid={`split-approve-${f}-${k}`}
                      aria-label={`Approve the ${FIELD_NAME[f]} of ${k}`}
                      checked={of(k)[f]}
                      disabled={disabled}
                      onChange={(e) => onChange(setPart(parts, k, f, e.target.checked, defaults))}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <span className="muted small" data-testid="split-approvals-summary">
        {splitApprovalsSummary(parts, keys, defaults)} You can change it later on each session.
      </span>
    </div>
  );
}

/**
 * On the epic card / coordinator page: approvals of every session of the epic that has not created its PR, and of new ones.
 * `c` is the coordinator's board entry, or `endedEpic(...)` once the coordinator ended (B-107): its sessions may still run.
 */
export function EpicApprovals({ c, onChanged }: { c: EpicApprovalsTarget; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  if (c.approvePlan === undefined || c.approvePR === undefined) return null; // an older server
  const change = async (field: ApprovalField, value: boolean) => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const r = await api.setApprovals(c.taskId, { [field === 'plan' ? 'approvePlan' : 'approvePR']: value, children: true });
      setNote(describeEpicChange(r, c));
    } catch (err) {
      setError(describeApprovalsError(err));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <div className="coord-section" data-testid="coordinator-approvals">
      <span className="coord-heading">◇ Approvals</span>
      <span className="muted small">
        Ask me to approve, for every session of this epic that has not created its PR{c.ended ? '' : ' and for new ones'}:
      </span>
      <div className="approvals-pick-row">
        {APPROVAL_FIELDS.map((f) => {
          const s = epicFlag(c, f);
          return <TriCheck key={f} testid={`coordinator-approve-${f}`} state={s.state} label={`the ${FIELD_NAME[f]}`} note={s.note} disabled={busy} onChange={(v) => void change(f, v)} />;
        })}
      </div>
      {note && (
        <span className="small" role="status" data-testid="coordinator-approvals-note">
          {note}
        </span>
      )}
      {error && (
        <div className="alert alert-wait" role="alert" data-testid="coordinator-approvals-error">
          {error}
        </div>
      )}
    </div>
  );
}

/** On a session page: what this session asks to approve, changeable until it created its PR. */
export function SessionApprovals({ task, onChanged }: { task: { id: string; state: string; approvePlan: boolean; approvePR: boolean }; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const now: Approvals = { plan: task.approvePlan, pr: task.approvePR };
  if (task.state === 'PR_CREATED') return <span data-testid="task-approvals">{approvalsLabel(now) === 'none' ? 'automatic' : approvalsLabel(now)}</span>;
  const change = async (field: ApprovalField, value: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.setApprovals(task.id, { [field === 'plan' ? 'approvePlan' : 'approvePR']: value });
    } catch (err) {
      setError(describeApprovalsError(err));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <span className="approvals-inline" data-testid="task-approvals">
      {APPROVAL_FIELDS.map((f) => {
        const can = canChangeApproval(task, f, now[f]);
        return (
          <TriCheck
            key={f}
            testid={`task-approve-${f}`}
            state={now[f] ? 'all' : 'none'}
            label={FIELD_NAME[f]}
            disabled={busy || !can}
            title={can ? `Ask me to approve the ${FIELD_NAME[f]}. Takes effect the next time the session reaches that step.` : 'The session waits for this approval now: approve or reject it.'}
            onChange={(v) => void change(f, v)}
          />
        );
      })}
      {error && (
        <span className="approvals-error small" role="alert" data-testid="task-approvals-error">
          {error}
        </span>
      )}
    </span>
  );
}
