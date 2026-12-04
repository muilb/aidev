import type { BoardGroup } from '../lib/boardNeeds';

/* B-104: choose which epics the board shows. A chip that is on is shown; with none on, everything is. */
export function EpicPicker({ groups, picked, onToggle, onClear }: { groups: BoardGroup[]; picked: string[]; onToggle: (key: string) => void; onClear: () => void }) {
  const on = picked.filter((k) => groups.some((g) => g.pick === k));
  return (
    <div className="epic-picker" role="group" aria-label="Epics shown" data-testid="epic-picker">
      <span className="muted small">Show</span>
      {groups.map((g) => {
        const active = on.includes(g.pick);
        return (
          <button key={g.key} type="button" className={`epic-chip${active ? ' is-on' : ''}`} aria-pressed={active} title={`${g.title ?? g.chip} — ${g.summary}`} data-testid="epic-chip" data-pick={g.pick} onClick={() => onToggle(g.pick)}>
            {active && <span aria-hidden="true">✓ </span>}
            {g.chip}
          </button>
        );
      })}
      {on.length > 0 ? (
        <button type="button" className="epic-chip-clear small" data-testid="epic-clear" onClick={onClear}>
          show all
        </button>
      ) : (
        <span className="muted small">all shown</span>
      )}
    </div>
  );
}
