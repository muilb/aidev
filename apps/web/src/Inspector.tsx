import { DiffView, Findings, GATE_NAMES, Timeline, statusIcon } from './Timeline';
import { agentName, formatDuration, iterationTitle } from './lib/format';
import { INSPECTOR_TABS, gateRounds, inspectorBadges, latestDiff, relativeText, reviewRounds, reviewTitle } from './lib/timeline';
import type { InspectorTab, TimelineModel } from './lib/timeline';
import type { SwimEvent, SwimStep } from './lib/swimlane';
import { Markdown } from './Markdown';
import { Swimlane } from './Swimlane';

const TAB_LABELS: Record<InspectorTab, string> = { diff: 'Diff', plan: 'Plan', gates: 'Gates', review: 'Review', flow: 'Flow', logs: 'Logs' };

function DiffTab({ model }: { model: TimelineModel }) {
  const diff = latestDiff(model);
  if (!diff) return <p className="muted small">No diff yet. It appears after the first implementation round.</p>;
  if (diff.files.length === 0 && diff.patch.trim() === '') return <p className="muted small">The latest round changed no files.</p>;
  return (
    <>
      <p className="muted small">
        Latest diff · {iterationTitle(model.sections.find((s) => s.items.includes(diff))?.iteration ?? 0)} · {diff.files.length} file(s), {diff.linesChanged} line(s)
      </p>
      {diff.truncated && <p className="alert alert-wait small">The diff was truncated because it is very large.</p>}
      <DiffView patch={diff.patch} defaultOpen />
    </>
  );
}

function GatesTab({ model }: { model: TimelineModel }) {
  const wt = model.worktree;
  const rounds = gateRounds(model);
  if (rounds.length === 0) return <p className="muted small">No gate has run yet.</p>;
  return (
    <div data-testid="inspector-gates">
      {rounds.map((r) => (
        <section key={r.iteration} className="insp-round">
          <h4>{iterationTitle(r.iteration)}</h4>
          {r.stages.map((st) => (
            <div key={st.id} className="insp-stage" data-stage={st.stage} data-status={st.status}>
              <div className="insp-stage-title">
                <span aria-hidden>{statusIcon(st.status)}</span> {GATE_NAMES[st.stage] ?? st.stage}
                {st.attempt > 1 && <span className="muted small"> · attempt {st.attempt}</span>}
              </div>
              {st.results.length === 0 && <p className="muted small">No gates configured for this stage.</p>}
              {st.results.map((g, i) => (
                <div key={i} className="insp-gate" data-testid="inspector-gate" data-gate={g.gate} data-status={g.status}>
                  <div className="gate-head">
                    <span aria-label={g.status}>{statusIcon(g.status)}</span> <strong>{g.gate}</strong>
                    <span className="muted">{relativeText(g.summary, wt)}</span>
                    {g.durationMs !== undefined && <span className="muted small">{formatDuration(g.durationMs)}</span>}
                  </div>
                  {g.findings.length > 0 && <Findings findings={g.findings} worktree={wt} />}
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

function ReviewTab({ model, reviewer }: { model: TimelineModel; reviewer?: string }) {
  const wt = model.worktree;
  const rounds = reviewRounds(model);
  if (rounds.length === 0) return <p className="muted small">No review yet.</p>;
  return (
    <div data-testid="inspector-review">
      {rounds.map(({ iteration, review }) => (
        <section key={review.id} className="insp-round">
          <h4>
            {iterationTitle(iteration)} · {reviewTitle(review, agentName('reviewer', review.providerId, reviewer)).replace(/^Review by /, '')}{' '}
            {review.parseError ? '❌ could not be parsed' : review.verdict === 'pass' ? '✅ pass' : '❌ fail'}
          </h4>
          {review.error && <p className="small">{relativeText(review.error, wt)}</p>}
          {review.parseError ? <p className="small">{relativeText(review.parseError, wt)}</p> : <Findings findings={review.findings} worktree={wt} />}
        </section>
      ))}
    </div>
  );
}

export function Inspector({
  model,
  plan,
  reviewer,
  tab,
  onTab,
  flowSteps,
  flowEvents,
  taskId,
}: {
  model: TimelineModel;
  plan: string | null;
  reviewer?: string;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  /** B-071: the flow of the task and its audit events (the Flow tab). */
  flowSteps?: SwimStep[];
  flowEvents?: SwimEvent[];
  taskId?: string;
}) {
  const badges = inspectorBadges(model, plan);
  return (
    <aside className="inspector card" data-testid="inspector" data-tab={tab}>
      <div className="insp-tabs" role="tablist">
        {INSPECTOR_TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`insp-tab${tab === t ? ' is-active' : ''}`}
            data-testid={`inspector-tab-${t}`}
            onClick={() => onTab(t)}
          >
            {TAB_LABELS[t]}
            {badges[t] !== undefined && <span className="gate-chip-count">{badges[t]}</span>}
          </button>
        ))}
      </div>
      <div className="insp-body" role="tabpanel" data-testid="inspector-panel">
        {tab === 'diff' && <DiffTab model={model} />}
        {tab === 'plan' && (plan ? <Markdown className="md-box plan" testid="inspector-plan" text={relativeText(plan, model.worktree)} /> : <p className="muted small">No plan yet.</p>)}
        {tab === 'gates' && <GatesTab model={model} />}
        {tab === 'review' && <ReviewTab model={model} reviewer={reviewer} />}
        {tab === 'flow' && (flowSteps ? <Swimlane steps={flowSteps} events={flowEvents ?? []} taskId={taskId} /> : <p className="muted small">Loading the flow…</p>)}
        {tab === 'logs' && <Timeline model={model} reviewer={reviewer} />}
      </div>
    </aside>
  );
}
