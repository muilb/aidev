/** B-064b: "Coordinator (epic)" choice of the New session form; shown only when Settings `coordinatorEnabled` is on. */
export function CoordinatorOption({ enabled, checked, onChange }: { enabled: boolean; checked: boolean; onChange: (v: boolean) => void }) {
  if (!enabled) return null;
  return (
    <label className="check">
      <input data-testid="task-coordinator" type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        Coordinator (epic)
        <small>
          Describe an epic. The coordinator only reads the repository and proposes how to split it into sessions, with their order; nothing runs until you approve a proposal on the Live board. The flow above is the flow of the sessions it creates; the skill above is not used.
        </small>
      </span>
    </label>
  );
}
