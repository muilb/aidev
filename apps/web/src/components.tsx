import type { ReactNode } from 'react';
import { stateLabel, stateTone } from './lib/format';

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
