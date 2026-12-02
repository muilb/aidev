import { useEffect, useRef, useState } from 'react';
import { NavLink, Route, Routes } from 'react-router-dom';
import { useMeta } from './hooks';
import { AuditPage } from './pages/Audit';
import { HarnessPage } from './pages/Harness';
import { NewTaskPage } from './pages/NewTask';
import { ProjectsPage } from './pages/Projects';
import { SettingsPage } from './pages/Settings';
import { TaskDetailPage } from './pages/TaskDetail';
import { TasksPage } from './pages/Tasks';

const NAV = [
  { to: '/', label: 'Tasks', id: 'nav-tasks', end: true },
  { to: '/new', label: 'New task', id: 'nav-new-task', end: false },
  { to: '/projects', label: 'Projects', id: 'nav-projects', end: false },
  { to: '/audit', label: 'Audit', id: 'nav-audit', end: false },
  { to: '/harness', label: 'Harness', id: 'nav-harness', end: false },
  { to: '/settings', label: 'Settings', id: 'nav-settings', end: false },
];

export function App() {
  const meta = useMeta();
  const navRef = useRef<HTMLElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const el = navRef.current;
    if (!el) return;
    const check = () => setOverflows(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : undefined;
    ro?.observe(el);
    window.addEventListener('resize', check);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', check);
    };
  }, []);
  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/" className="brand" data-testid="brand">
            aidev
          </NavLink>
          <nav ref={navRef} className={`nav${overflows ? ' overflows' : ''}`} aria-label="Main">
            {NAV.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} data-testid={n.id} className={({ isActive }) => (isActive ? 'active' : '')}>
                {n.label}
              </NavLink>
            ))}
          </nav>
          {meta.data?.fake && (
            <span className="fake-badge" data-testid="fake-badge" title={`Agents are scripted (AIDEV_FAKE=${meta.data.fakeMode}). Gates, git, DB and audit are real; no Jev, no gh, pushes only to local-path remotes.`}>
              FAKE MODE
            </span>
          )}
        </div>
      </header>
      <main className="container">
        <Routes>
          <Route path="/" element={<TasksPage />} />
          <Route path="/new" element={<NewTaskPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/tasks/:id" element={<TaskDetailPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/harness" element={<HarnessPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<p className="empty">Page not found.</p>} />
        </Routes>
      </main>
    </>
  );
}
