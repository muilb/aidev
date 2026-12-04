import { useEffect } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { BoardPage } from './pages/Board';
import { AuditPage } from './pages/Audit';
import { HarnessPage } from './pages/Harness';
import { NewTaskPage } from './pages/NewTask';
import { ProjectsPage } from './pages/Projects';
import { SkillsPage } from './pages/Skills';
import { SettingsPage } from './pages/Settings';
import { TaskDetailPage } from './pages/TaskDetail';
import { TasksPage } from './pages/Tasks';
import { Sidebar } from './Sidebar';
import { useLoad } from './hooks';
import { api } from './lib/api';
import { recentSessions } from './lib/sessions';
import { isBoardAction, nextSessionId, shortcutFor } from './lib/shortcuts';

const SESSION_PATH = /^\/tasks\/([^/]+)$/;

/** Approve the plan or PR of the open session (shortcut `a`), after a short confirmation. */
async function approveOpenSession(id: string) {
  const t = await api.task(id);
  if (!t.pendingApproval) return;
  const what = t.pendingApproval === 'plan' ? 'the plan' : 'the pull request';
  if (!window.confirm(`Approve ${what}?`)) return;
  await (t.pendingApproval === 'plan' ? api.approvePlan(id) : api.approvePR(id));
}

export function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const tasks = useLoad(() => api.tasks());
  const reloadTasks = tasks.reload;
  // The j/k list is the sidebar's "recent sessions"; it is refreshed on every navigation.
  useEffect(() => {
    reloadTasks();
  }, [location.pathname, reloadTasks]);
  const ids = recentSessions(tasks.data ?? [], 8).map((t) => t.id);
  const idsKey = ids.join('\n');

  // One listener for the whole app (B-073). Keys are ignored while typing; see lib/shortcuts.ts.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const action = shortcutFor({
        key: ev.key,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        altKey: ev.altKey,
        target: ev.target as HTMLElement | null,
      });
      if (!action) return;
      // B-105: on the Live board j / k / a / o act on the selected card (pages/Board.tsx has its own listener).
      if (location.pathname === '/board' && isBoardAction(action)) return;
      if (action === 'open') return;
      const current = SESSION_PATH.exec(location.pathname)?.[1];
      if (action === 'new-session') {
        ev.preventDefault();
        navigate('/new');
      } else if (action === 'next-session' || action === 'prev-session') {
        const next = nextSessionId(idsKey ? idsKey.split('\n') : [], current, action === 'next-session' ? 1 : -1);
        if (!next) return;
        ev.preventDefault();
        navigate(`/tasks/${next}`);
      } else if (current) {
        ev.preventDefault();
        approveOpenSession(current).catch((e: unknown) => window.alert(e instanceof Error ? e.message : String(e)));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, location.pathname, idsKey]);

  return (
    <div className="app-shell">
      <Sidebar />
      <main className="container">
        <Routes>
          <Route path="/" element={<TasksPage />} />
          <Route path="/new" element={<NewTaskPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/tasks/:id" element={<TaskDetailPage />} />
          <Route path="/board" element={<BoardPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/skills" element={<SkillsPage />} />
          <Route path="/harness" element={<HarnessPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<p className="empty">Page not found.</p>} />
        </Routes>
      </main>
    </div>
  );
}
