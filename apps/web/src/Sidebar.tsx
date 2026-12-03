import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useLoad, useMeta, useTaskListEvents } from './hooks';
import { api } from './lib/api';
import { stateLabel } from './lib/format';
import { afterPermission, detectNeedsTransitions, loadNotifyEnabled, notificationContent, saveNotifyEnabled, toggleOutcome, type NeedsSnapshot, type NotifyPermission, type StorageLike } from './lib/notify';
import { applySlotsEvent, needsYou, recentSessions, sessionDotTone, sessionTitle, slotsFull, slotsText, type Slots } from './lib/sessions';
import { SHORTCUT_HINT } from './lib/shortcuts';

/** `nav-new-task` is the "New session" button (B-029: route and testids kept). */
const NAV = [
  { to: '/', label: 'Sessions', id: 'nav-tasks', end: true },
  { to: '/board', label: 'Live board', id: 'nav-board', end: false },
  { to: '/projects', label: 'Projects', id: 'nav-projects', end: false },
  { to: '/audit', label: 'Audit', id: 'nav-audit', end: false },
  { to: '/skills', label: 'Skills', id: 'nav-skills', end: false },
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


function safeStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function currentPermission(): NotifyPermission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** B-030: a switch for browser notifications; one is shown when a session turns into "needs you" (see lib/notify.ts). */
function useNeedsYouNotifications(tasks: Parameters<typeof needsYou>[0] | undefined) {
  const nav = useNavigate();
  // A saved "on" only counts while the browser still grants the permission.
  const [on, setOn] = useState(() => loadNotifyEnabled(safeStorage()) && currentPermission() === 'granted');
  const [message, setMessage] = useState<string>();
  const prev = useRef<NeedsSnapshot | undefined>(undefined);
  useEffect(() => {
    if (!tasks) return;
    const { fresh, next } = detectNeedsTransitions(prev.current, tasks);
    prev.current = next;
    if (!on || currentPermission() !== 'granted') return;
    for (const { task, kind } of fresh) {
      const c = notificationContent(task, kind);
      try {
        const n = new Notification(c.title, { body: c.body, tag: c.tag });
        n.onclick = () => {
          window.focus();
          nav(`/tasks/${task.id}`);
          n.close();
        };
      } catch {
        // some browsers only allow notifications from a service worker
      }
    }
  }, [tasks, on, nav]);
  const apply = (enabled: boolean, msg?: string) => {
    setOn(enabled);
    setMessage(msg);
    saveNotifyEnabled(safeStorage(), enabled);
  };
  const toggle = (want: boolean) => {
    const out = toggleOutcome(currentPermission(), want);
    if (!out.ask) return apply(out.enabled, out.message);
    void Notification.requestPermission().then(
      (r) => {
        const after = afterPermission(r);
        apply(after.enabled, after.message);
      },
      () => apply(false, 'Could not ask for notification permission.'),
    );
  };
  return { on, message, toggle };
}

/**
 * B-094: on a narrow screen the nav scrolls sideways, so the active item can sit off-screen after a
 * route change. Bring it into view, but only when the nav really overflows, and leave the page's own
 * scroll position alone (scrollIntoView also scrolls the window when the nav is above the fold).
 */
function useRevealActiveNav(nav: RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  useEffect(() => {
    const el = nav.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    const active = el.querySelector<HTMLElement>('a.active');
    if (!active) return;
    const x = window.scrollX;
    const y = window.scrollY;
    active.scrollIntoView({ inline: 'center', block: 'nearest' });
    if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
  }, [pathname, nav]);
}

export function Sidebar() {
  const meta = useMeta();
  const navRef = useRef<HTMLElement>(null);
  useRevealActiveNav(navRef);
  const tasks = useLoad(() => api.tasks());
  const { slots, onSlots } = useSlots();
  useTaskListEvents(tasks.reload, onSlots);
  const recent = recentSessions(tasks.data ?? [], 8);
  const needsCount = needsYou(tasks.data ?? []).length;
  const notify = useNeedsYouNotifications(tasks.data);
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
      <nav className="side-nav" aria-label="Main" ref={navRef}>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end} data-testid={n.id} className={({ isActive }) => (isActive ? 'active' : '')}>
            {n.label}
            {n.id === 'nav-tasks' && needsCount > 0 && (
              <span className="count-pill" data-testid="nav-needs-count" title="Sessions that need you">
                {needsCount}
              </span>
            )}
          </NavLink>
        ))}
      </nav>
      <div className={`slots-box${slotsFull(slots) ? ' full' : ''}`} data-testid="slots-box" title="Sessions running at once (Settings: parallel sessions)">
        <span className="muted small">Parallel slots</span>
        <strong data-testid="slots-value">{slotsText(slots)}</strong>
      </div>
      <label className="inline-check notify-toggle small" title="Show a browser notification when a session needs you">
        <input type="checkbox" data-testid="notify-toggle" checked={notify.on} onChange={(e) => notify.toggle(e.target.checked)} />
        <span>Notify me when a session needs me</span>
      </label>
      {notify.message && (
        <div className="muted small notify-note" role="status" data-testid="notify-note">
          {notify.message}
        </div>
      )}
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
      <div className="muted small shortcuts-hint" data-testid="shortcuts-hint">
        {SHORTCUT_HINT}
      </div>
    </aside>
  );
}
