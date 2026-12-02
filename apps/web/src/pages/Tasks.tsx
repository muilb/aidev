import { useState } from 'react';
import { Link } from 'react-router-dom';
import { depLabel } from '../lib/board';
import { Empty, ErrorNote, Page, StateBadge } from '../components';
import { useLoad, useTaskListEvents } from '../hooks';
import { NeedsYouItem } from '../NeedsYou';
import { api } from '../lib/api';
import { formatDateTime, outcomeLabel } from '../lib/format';
import { filterSessions, modelText, needsYou, pipelineMini, projectOptions, roundsText, sessionTitle, STATUS_FILTERS, type StatusFilter } from '../lib/sessions';

export function TasksPage() {
  const tasks = useLoad(() => api.tasks());
  useTaskListEvents(tasks.reload);
  const [status, setStatus] = useState<StatusFilter>('all');
  const [projectId, setProjectId] = useState('');
  const all = tasks.data ?? [];
  const needs = needsYou(all);
  const shown = filterSessions(all, { status, projectId });
  const projects = projectOptions(all);
  return (
    <Page
      title="Sessions"
      actions={
        <Link className="btn primary" to="/new" data-testid="tasks-new-button">
          New session
        </Link>
      }
    >
      <ErrorNote error={tasks.error} />
      {tasks.loading && !tasks.data && !tasks.error && <div className="empty" data-testid="tasks-loading">Loading sessions…</div>}
      {tasks.data && tasks.data.length === 0 && <Empty>No sessions yet. Create one to get started.</Empty>}
      {needs.length > 0 && (
        <section className="card needs-you" data-testid="needs-you" aria-label="Needs you">
          <h2>
            Needs you <span className="count-pill" data-testid="needs-you-count">{needs.length}</span>
          </h2>
          <ul className="needs-list">
            {needs.map(({ task, kind }) => (
              <NeedsYouItem key={task.id} task={task} kind={kind} onDone={tasks.reload} />
            ))}
          </ul>
        </section>
      )}
      {tasks.data && tasks.data.length > 0 && (
        <>
          <div className="filter-bar" data-testid="task-filters">
            <label>
              <span className="muted small">Status</span>
              <select data-testid="filter-status" value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
                {STATUS_FILTERS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="muted small">Project</span>
              <select data-testid="filter-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <span className="muted small" data-testid="filter-count">
              {shown.length} of {all.length}
            </span>
          </div>
          {shown.length === 0 && <Empty>No session matches this filter.</Empty>}
          {shown.length > 0 && (
            <div className="card flush">
              <div className="scroll-x">
                <table className="table tasks-table" data-testid="task-list">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Session</th>
                      <th>Repository</th>
                      <th>Pipeline</th>
                      <th>Models</th>
                      <th title="rounds used / maximum">Rounds</th>
                      <th>State</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((t) => (
                      <tr key={t.id} data-testid="task-row" data-task-id={t.id} data-state={t.state}>
                        <td className="muted nowrap">{t.seq}</td>
                        <td className="task-cell">
                          <Link to={`/tasks/${t.id}`} data-testid="task-link">
                            {sessionTitle(t, 90)}
                          </Link>
                        </td>
                        <td className="muted">{t.projectName}</td>
                        <td>
                          <ol className="pipe-mini" data-testid="task-pipeline" aria-label="Progress">
                            {pipelineMini(t).map((c) => (
                              <li key={c.key} className={`pipe-cell pipe-${c.status}`} data-step={c.key} data-status={c.status} title={c.title}>
                                {c.short}
                              </li>
                            ))}
                          </ol>
                        </td>
                        <td className="muted small mono" data-testid="task-models">
                          {modelText(t)}
                        </td>
                        <td className="muted nowrap" data-testid="task-rounds">
                          {roundsText(t)}
                        </td>
                        <td>
                          <StateBadge state={t.state} label={outcomeLabel(t.state, { kind: t.prKind, url: t.prUrl })} testId="task-row-state" />
                          {depLabel(t) && (
                            <div className="muted small" data-testid="task-row-dep">
                              {depLabel(t)}
                            </div>
                          )}
                        </td>
                        <td className="muted small">{formatDateTime(t.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </Page>
  );
}
