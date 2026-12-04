import { useCallback, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import { orderedSessions, pickedSeqOf, resolveSelectedId } from '../lib/boardFlow';
import { BOARD_KEYS_HINT } from '../lib/boardHarness';
import { nextSessionId, shortcutFor } from '../lib/shortcuts';
import { groupBoard, pickedEpicsOf, showsEpicPicker, toggleEpic, visibleGroups } from '../lib/boardNeeds';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { BoardHeader } from '../board/BoardHeader';
import { EpicLog } from '../board/EpicLog';
import { EpicPicker } from '../board/EpicPicker';
import { HarnessColumn } from '../board/HarnessColumn';
import { SessionGroups } from '../board/SessionGroups';
import { NeedsQueue } from '../board/NeedsQueue';
import { SessionSwimlane } from '../board/SessionSwimlane';
import type { BoardPanelsData } from '../lib/boardPanels';

const POLL_MS = 5000;

/* B-100 (D-167), B-104, B-105 (D-171): the "Needs you" queue on top; then the coordinator column (left, sticky), the session
   cards (middle) and the Harness column (right); the selected session's swimlane full width below, then the Epic log.
   Narrow screens stack everything. The flow diagram is on the Harness page. */
export function BoardPage() {
  const board = useLoad(() => api.board());
  const { reload } = board;
  useBoardEvents(reload);
  // Gate locks have no SSE event (D-138): poll lightly.
  useEffect(() => {
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [reload]);
  // B-103: the card the user clicked is in the URL (?s=<seq>): it survives a reload and can be shared. Without it, or once
  // that session left the board, the default applies (needs you, else running, else first).
  const [params, setParams] = useSearchParams();
  const pickedSeq = pickedSeqOf(params.get('s'));
  const b = board.data;
  const coordinators = b?.coordinators ?? [];
  // B-104: the epics picked in the URL (?e=20,22,other); none = all. The "Needs you" queue is never filtered.
  const allGroups = b ? groupBoard(b.sessions, b.finished, coordinators) : [];
  const pickedEpics = pickedEpicsOf(params.get('e'));
  const groups = visibleGroups(allGroups, pickedEpics);
  const filtered = groups.length < allGroups.length;
  const shownCoordinators = filtered ? coordinators.filter((c) => groups.some((g) => g.epicTaskId === c.taskId)) : coordinators;
  const setEpics = useCallback(
    (next: string[]) => {
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next.length === 0) p.delete('e');
          else p.set('e', next.join(','));
          return p;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  const ordered = orderedSessions(groups);
  const picked = pickedSeq === null ? null : (ordered.find((s) => s.seq === pickedSeq)?.taskId ?? null);
  const selectedId = resolveSelectedId(ordered, picked);
  const setPicked = useCallback(
    (taskId: string | null) => {
      const seq = taskId === null ? null : b?.sessions.find((s) => s.taskId === taskId)?.seq;
      // A session picked from "Needs you" may sit in an epic the picker hides: show everything again, so it is selected.
      const hidden = taskId !== null && !ordered.some((s) => s.taskId === taskId);
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (seq == null) next.delete('s');
          else next.set('s', String(seq));
          if (hidden) next.delete('e');
          return next;
        },
        { replace: true },
      );
    },
    [b, ordered, setParams],
  );
  const selected = ordered.find((s) => s.taskId === selectedId);
  // Forget a pick once its session left the board, so it does not take over again if that session comes back.
  const pickedGone = pickedSeq !== null && b !== undefined && picked === null;
  useEffect(() => {
    if (pickedGone) setPicked(null);
  }, [pickedGone, setPicked]);
  // B-105: keys act on the selected card: j / k step through the cards in the order shown, a approves what that session
  // waits for (after a confirmation), o opens it. Ignored while typing (lib/shortcuts.ts).
  const navigate = useNavigate();
  const orderKey = ordered.map((s) => s.taskId).join('\n');
  const pending = selected?.pendingApproval;
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const action = shortcutFor({ key: ev.key, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, altKey: ev.altKey, target: ev.target as HTMLElement | null });
      if (!action || action === 'new-session') return;
      if (action === 'next-session' || action === 'prev-session') {
        const next = nextSessionId(orderKey ? orderKey.split('\n') : [], selectedId ?? undefined, action === 'next-session' ? 1 : -1);
        if (!next) return;
        ev.preventDefault();
        setPicked(next);
      } else if (!selectedId) {
        return;
      } else if (action === 'open') {
        ev.preventDefault();
        navigate(`/tasks/${selectedId}`);
      } else if (pending) {
        ev.preventDefault();
        if (!window.confirm(`Approve ${pending === 'plan' ? 'the plan' : 'the pull request'} of the selected session?`)) return;
        (pending === 'plan' ? api.approvePlan(selectedId) : api.approvePR(selectedId)).catch((e: unknown) => window.alert(e instanceof Error ? e.message : String(e))).finally(reload);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [orderKey, selectedId, pending, setPicked, navigate, reload]);
  return (
    <Page title="Live board">
      <ErrorNote error={board.error} />
      {!b && board.loading && <p className="muted">Loading…</p>}
      {b && (
        <div className="board-page">
          <BoardHeader b={b} />
          <NeedsQueue b={b} onSelect={setPicked} onDecided={reload} />
          {showsEpicPicker(allGroups) && <EpicPicker groups={allGroups} picked={pickedEpics} onToggle={(k) => setEpics(toggleEpic(pickedEpics, k))} onClear={() => setEpics([])} />}
          {/* B-105: epics on the left, the sessions in the middle, what the harness does on its own on the right. The flow
              diagram moved to the Harness page ("How it works"). */}
          <div className={`board-layout has-harness${shownCoordinators.length > 0 ? ' has-coord' : ''}`}>
            <CoordinatorStrip coordinators={shownCoordinators} onDecided={reload} />
            <section className="board-sessions" aria-label="Sessions">
              <SessionGroups groups={groups} selectedId={selectedId} onSelect={setPicked} />
              {ordered.length > 0 && (
                <p className="board-keys muted small" data-testid="board-keys">
                  {BOARD_KEYS_HINT}
                </p>
              )}
            </section>
            <HarnessColumn b={b as typeof b & BoardPanelsData} />
          </div>
          {/* keyed: a new selection mounts the block again, with its short fade-in (B-101) */}
          {selected && <SessionSwimlane key={selected.taskId} s={selected} events={b.events} />}
          <h2 className="section-title">Epic log</h2>
          <EpicLog entries={b.harnessLog} coordinators={coordinators} sessions={b.sessions} />
        </div>
      )}
    </Page>
  );
}
