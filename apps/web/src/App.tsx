import { Route, Routes } from 'react-router-dom';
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

export function App() {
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
