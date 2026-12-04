import { useCallback, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { api } from '../lib/api';
import { lockText } from '../lib/board';
import { orderedSessions, pickedSeqOf, resolveSelectedId } from '../lib/boardFlow';
import { boardEpics } from '../lib/boardLayout';
import { groupBoard, pickedEpicsOf, showsEpicPicker, toggleEpic, visibleGroups } from '../lib/boardNeeds';
import { CoordinatorStrip } from '../CoordinatorStrip';
import { BoardHeader } from '../board/BoardHeader';
import { EpicLog } from '../board/EpicLog';
import { EpicPicker } from '../board/EpicPicker';
import { FlowDiagram } from '../board/FlowDiagram';
import { NeedsQueue } from '../board/NeedsQueue';
import { SessionSwimlane } from '../board/SessionSwimlane';
import type { BoardPanelsData } from '../lib/boardPanels';

const POLL_MS = 5000;

/* B-100 (D-167): coordinator column on the left (sticky), the flow diagram on the right, the selected session's swimlane
   full width below, then Gate locks and the Epic log. Narrow screens stack everything. */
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
  return (
    <Page title="Live board">
      <ErrorNote error={board.error} />
      {!b && board.loading && <p className="muted">Loading…</p>}
      {b && (
        <div className="board-page">
          <BoardHeader b={b} />
          <NeedsQueue b={b} sessions={b.sessions} onSelect={setPicked} onDecided={reload} />
          {showsEpicPicker(allGroups) && <EpicPicker groups={allGroups} picked={pickedEpics} onToggle={(k) => setEpics(toggleEpic(pickedEpics, k))} onClear={() => setEpics([])} />}
          <div className={`board-layout${shownCoordinators.length > 0 ? ' has-coord' : ''}`}>
            <CoordinatorStrip coordinators={shownCoordinators} onDecided={reload} />
            <FlowDiagram b={b as typeof b & BoardPanelsData} epics={boardEpics(b)} groups={groups} selectedId={selectedId} onSelect={setPicked} />
          </div>
          {/* keyed: a new selection mounts the block again, with its short fade-in (B-101) */}
          {selected && <SessionSwimlane key={selected.taskId} s={selected} events={b.events} />}
          <h2 className="section-title">Gate locks</h2>
          {b.locks.length === 0 ? (
            <p className="board-none muted small" data-testid="board-locks-empty">
              No gate lock is held or awaited.
            </p>
          ) : (
            <table className="table" data-testid="board-locks">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Lock</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {b.locks.map((l) => (
                  <tr key={`${l.projectId}/${l.name}`} data-testid="board-lock" data-held={String(l.held)}>
                    <td className="mono small">{l.projectId}</td>
                    <td className="mono small">{l.name}</td>
                    <td>{lockText(l)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h2 className="section-title">Epic log</h2>
          <EpicLog entries={b.harnessLog} coordinators={coordinators} sessions={b.sessions} />
        </div>
      )}
    </Page>
  );
}
