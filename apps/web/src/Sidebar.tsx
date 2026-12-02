import { useCallback, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { useLoad, useMeta, useTaskListEvents } from './hooks';
import { api } from './lib/api';
import { stateLabel } from './lib/format';
import { applySlotsEvent, recentSessions, sessionDotTone, sessionTitle, slotsFull, slotsText, type Slots } from './lib/sessions';

/** `nav-new-task` is the "New session" button (B-029: route and testids kept). */
const NAV = [
  { to: '/', label: 'Sessions', id: 'nav-tasks', end: true },
  { to: '/projects', label: 'Projects', id: 'nav-projects', end: false },
  { to: '/audit', label: 'Audit', id: 'nav-audit', end: false },
  { to: '/harness', label: 'Harness', id: 'nav-harness', end: false },
  { to: '/settings', label: 'Settings', id: 'nav-settings', end: false },
];

/** Parallel slots (D-124): loaded once, then kept up to date by `slots_changed` on /api/events. */
function useSlots(): { slots: Slots | undefined; onSlots: (ev: unknown) => void } {
  const initial = useLoad(() => api.slots());
  const [live, setLive] = useState<Slots>();
  const onSlots = useCallback((ev: unknown) => setLive((prev) => applySlotsEvent(prev, ev)), []);
  return { slots: live ?? initial.data, onSlots };
}

export function Sidebar() {
  const meta = useMeta();
  const tasks = useLoad(() => api.tasks());
  const { slots, onSlots } = useSlots();
  useTaskListEvents(tasks.reload, onSlots);
  const recent = recentSessions(tasks.data ?? [], 8);
  return (
    <aside className="sidebar" data-testid="sidebar">
      <div className="sidebar-head">
        <NavLink to="/" className="brand" data-testid="brand">
          aidev
        </NavLink>
        {meta.data?.fake && (
          <span className="fake-badge" data-testid="fake-badge" title={`Agents are scripted (AIDEV_FAKE=${meta.data.fakeMode}). Gates, git, DB and audit are real; no Jev, no gh, pushes only to local-path remotes.`}>
            FAKE MODE
          </span>
        )}
      </div>
      <Link to="/new" className="btn primary sidebar-new" data-testid="nav-new-task">
        + New session
      </Link>
      <nav className="side-nav" aria-label="Main">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end} data-testid={n.id} className={({ isActive }) => (isActive ? 'active' : '')}>
            {n.label}
          </NavLink>
        ))}
      </nav>
      <div className={`slots-box${slotsFull(slots) ? ' full' : ''}`} data-testid="slots-box" title="Sessions running at once (Settings: parallel sessions)">
        <span className="muted small">Parallel slots</span>
        <strong data-testid="slots-value">{slotsText(slots)}</strong>
      </div>
      <div className="recent" data-testid="recent-sessions">
        <div className="side-title">Recent sessions</div>
        {recent.length === 0 && <div className="muted small">{tasks.loading ? 'Loading…' : 'No sessions yet.'}</div>}
        <ul>
          {recent.map((t) => {
            const tone = sessionDotTone(t);
            return (
              <li key={t.id}>
                <NavLink to={`/tasks/${t.id}`} data-testid="recent-session" data-task-id={t.id} data-state={t.state} title={`#${t.seq} · ${stateLabel(t.state)}`}>
                  <span className={`dot tone-${tone}`} aria-hidden data-testid="recent-session-dot" data-tone={tone} />
                  <span className="recent-title">{sessionTitle(t)}</span>
                </NavLink>
              </li>
            );
          })}
        </ul>
      </div>
    </aside>
  );
}
