import type { ReactNode } from 'react';
import { useState } from 'react';
import { stateLabel, stateTone } from './lib/format';
import { stepMark, type StepView } from './lib/stepper';

export function StateBadge({ state, label, testId = 'state-badge' }: { state: string; label?: string; testId?: string }) {
  return (
    <span className={`badge tone-${stateTone(state)}`} data-testid={testId} data-state={state}>
      {stateTone(state) === 'run' && <span className="pulse" aria-hidden />}
      {label ?? stateLabel(state)}
    </span>
  );
}

export function ErrorNote({ error }: { error?: string | null }) {
  return error ? (
    <div className="alert alert-bad" role="alert" data-testid="form-error">
      {error}
    </div>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="page">
      <div className="page-head">
        <h1>{title}</h1>
        {actions && <div className="page-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** Render `backtick` spans as <code>. */
export function inlineCode(text: string): ReactNode[] {
  return text.split('`').map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

/** Plan › Approval › Implement › Gates › Review › PR; a click scrolls the transcript to that step. */
export function Stepper({ steps }: { steps: StepView[] }) {
  if (steps.length === 0) return null;
  return (
    <ol className="stepper" data-testid="stepper" aria-label="Task progress">
      {steps.map((st) => (
        <li key={st.key}>
          <button
            type="button"
            className={`step step-${st.status}`}
            data-testid="stepper-step"
            data-step={st.key}
            data-status={st.status}
            disabled={!st.anchor}
            title={st.anchor ? `Go to ${st.label}` : `${st.label}: ${st.status}`}
            onClick={() => st.anchor && document.getElementById(st.anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          >
            <span className="step-mark" aria-hidden>
              {stepMark(st.status)}
            </span>
            {st.label}
            {st.round && <span className="step-round">{st.round}</span>}
          </button>
        </li>
      ))}
    </ol>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn small-btn"
      data-testid="copy-worktree"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => undefined,
        );
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}
