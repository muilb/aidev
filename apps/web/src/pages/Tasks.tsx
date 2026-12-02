import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page, StateBadge } from '../components';
import { useLoad, useTaskListEvents } from '../hooks';
import { api } from '../lib/api';
import { formatDateTime, outcomeLabel, truncate } from '../lib/format';

export function TasksPage() {
  const tasks = useLoad(() => api.tasks());
  useTaskListEvents(tasks.reload);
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
      {tasks.data && tasks.data.length > 0 && (
        <div className="card flush">
          <div className="scroll-x">
          <table className="table tasks-table" data-testid="task-list">
            <thead>
              <tr>
                <th>#</th>
                <th>Session</th>
                <th>Repository</th>
                <th>State</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {tasks.data.map((t) => (
                <tr key={t.id} data-testid="task-row" data-task-id={t.id} data-state={t.state}>
                  <td className="muted nowrap">{t.seq}</td>
                  <td className="task-cell">
                    <Link to={`/tasks/${t.id}`} data-testid="task-link">
                      {truncate(t.description.split('\n')[0] ?? '', 90)}
                    </Link>
                  </td>
                  <td className="muted">{t.projectName}</td>
                  <td>
                    <StateBadge state={t.state} label={outcomeLabel(t.state, { kind: t.prKind, url: t.prUrl })} testId="task-row-state" />
                  </td>
                  <td className="muted small">{formatDateTime(t.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}
    </Page>
  );
}
