import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { coordinatorAtCap, depLabel, queuedNote } from '../lib/board';
import { roundCap } from '../lib/sessions';
import { coordinatorBadge, coordinatorEndNote, coordinatorTurnText, isCoordinator } from '../lib/coordinator';
import { SessionApprovals } from '../board/ApprovalControls';
import { CoordinatorSessionPanel } from '../CoordinatorStrip';
import { CopyButton, ErrorNote, StateBadge, Stepper, inlineCode } from '../components';
import { ForkButton, ForkedFrom } from '../ForkButton';
import { Inspector } from '../Inspector';
import { stepsFromFlowDef } from '../lib/swimlane';
import { useLoad, useMeta, useTaskStream } from '../hooks';
import { api, ApiError } from '../lib/api';
import { AskAgent } from '../board/AskAgent';
import { askButtonLabel, askCost, canAskEnded, type AskCost } from '../lib/ask';
import { formatTokens, outcomeLabel, reasonLabel } from '../lib/format';
import { BUDGET_HINT, budgetBar, roleTokens } from '../lib/budget';
import { budgetUsed, buildStepper, totalTokens } from '../lib/stepper';
import { currentModel, relativeText, type InspectorTab } from '../lib/timeline';
import { isTerminal, type Task } from '../lib/types';
import { Markdown } from '../Markdown';
import { ResumePanel } from '../ResumePanel';
import { RerunButton, RerunOf } from '../RerunButton';
import { ErrorCard, Timeline } from '../Timeline';

/** B-102 (D-173): ask the agent about a session that ended FAILED / STOPPED, before deciding to resume or fork it. */
function EndedAsk({ task, cost, onAnswered }: { task: Task; cost?: AskCost; /** B-107: an answer came in: the tokens changed. */ onAnswered: () => void }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(0);
  return (
    <div className="stack ended-ask" data-testid="ended-ask">
      <div className="row">
        <button className="btn" aria-expanded={open} data-testid="ask-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide questions' : askButtonLabel(asked)}
        </button>
        <span className="muted small">Ask why it ended or what is left. The agent only reads; nothing changes until you resume.</span>
      </div>
      {open && <AskAgent taskId={task.id} kind="ended" cost={cost} onBusy={(busy) => !busy && onAnswered()} onCount={setAsked} />}
    </div>
  );
}

function Approvals({ task, onDone, cost, onAnswered }: { task: Task; onDone: () => void; cost?: AskCost; /** B-107: an answer came in: the tokens changed. */ onAnswered: () => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // B-102: a question to the agent before deciding; the decision buttons wait while it answers.
  const [asking, setAsking] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [asked, setAsked] = useState(0);
  // B-102 (D-176), PR only: send the change back to the agent.
  const [changing, setChanging] = useState(false);
  const [change, setChange] = useState('');
  const [lastQuestion, setLastQuestion] = useState('');
  const kind = task.pendingApproval;
  if (!kind) return null;

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      setRejecting(false);
      setChanging(false);
      setChange('');
      setComment('');
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const isPlan = kind === 'plan';
  return (
    <div className="card approval" data-testid="approval-panel" data-kind={kind}>
      <h2>{isPlan ? 'Approve the plan?' : 'Approve the pull request?'}</h2>
      {isPlan ? (
        <Markdown className="md-box plan" testid="plan-text" text={task.plan || '(empty plan)'} />
      ) : (
        <p className="muted">All gates and the review passed. Check the latest diff below, then approve to push branch {task.branch ? <code>{task.branch}</code> : 'the branch'} and open the PR.</p>
      )}
      {rejecting && (
        <label>
          <span>{isPlan ? 'What should change in the plan?' : 'Reason (optional)'}</span>
          <textarea data-testid={isPlan ? 'reject-plan-comment' : 'reject-pr-comment'} rows={3} value={comment} onChange={(e) => setComment(e.target.value)} autoFocus />
        </label>
      )}
      {changing && (
        <div className="stack" data-testid="pr-changes-form">
          <label>
            <span>What should the agent change?</span>
            <textarea data-testid="pr-changes-text" rows={3} value={change} onChange={(e) => setChange(e.target.value)} maxLength={4000} autoFocus />
          </label>
          <div className="btn-row">
            <button className="btn primary" disabled={busy || answering || !change.trim()} data-testid="pr-changes-confirm" onClick={() => run(() => api.requestPRChanges(task.id, change.trim()))}>
              Send back to the agent
            </button>
            <button className="btn" disabled={busy} onClick={() => setChanging(false)}>
              Cancel
            </button>
          </div>
          <p className="hint">The agent works on top of what is there; gates and review run again, then the session comes back here.</p>
        </div>
      )}
      <ErrorNote error={error} />
      <div className="btn-row">
        <button
          className="btn primary"
          disabled={busy || answering}
          data-testid={isPlan ? 'approve-plan-button' : 'approve-pr-button'}
          onClick={() => run(() => (isPlan ? api.approvePlan(task.id) : api.approvePR(task.id)))}
        >
          Approve
        </button>
        {!isPlan && !changing && (
          <button className="btn" disabled={busy || answering} data-testid="pr-changes-button" onClick={() => { setChange((c) => c || lastQuestion); setChanging(true); setRejecting(false); }}>
            Request changes…
          </button>
        )}
        {!rejecting ? (
          <button className="btn danger" disabled={busy || answering} data-testid={isPlan ? 'reject-plan-button' : 'reject-pr-button'} onClick={() => { if (isPlan) setComment((c) => c || lastQuestion); setRejecting(true); }}>
            {isPlan ? 'Revise plan…' : 'Reject…'}
          </button>
        ) : (
          <>
            <button
              className="btn danger"
              disabled={busy || answering || (isPlan && !comment.trim())}
              data-testid={isPlan ? 'reject-plan-confirm' : 'reject-pr-confirm'}
              onClick={() => run(() => (isPlan ? api.rejectPlan(task.id, comment.trim()) : api.rejectPR(task.id, comment.trim() || undefined)))}
            >
              {isPlan ? 'Plan again with this' : 'Confirm reject'}
            </button>
            <button className="btn" disabled={busy} onClick={() => setRejecting(false)}>
              Cancel
            </button>
          </>
        )}
        <button className="btn" aria-expanded={asking} data-testid="ask-toggle" onClick={() => setAsking((v) => !v)}>
          {asking ? 'Hide questions' : askButtonLabel(asked)}
        </button>
      </div>
      {asking && <AskAgent taskId={task.id} kind={kind} cost={cost} onBusy={(busy) => { setAnswering(busy); if (!busy) onAnswered(); }} onCount={setAsked} onLast={setLastQuestion} />}
      {!isPlan && <p className="hint">Rejecting stops the session and keeps the branch and worktree.</p>}
    </div>
  );
}

/** B-072: the token cap as a bar (`<progress>`) with "used / cap". */
function BudgetMeter({ used, cap }: { used: number; cap: number | null | undefined }) {
  const bar = budgetBar(used, cap);
  if (!bar) return null;
  return (
    <span data-testid="task-budget" data-exhausted={bar.exhausted} data-near={bar.near} title={BUDGET_HINT}>
      <span className="muted">Budget</span> <progress value={bar.pct} max={100} style={{ width: 80, verticalAlign: 'middle' }} /> <span className={bar.exhausted ? 'danger' : bar.near ? 'warn' : undefined}>{bar.text}</span>
    </span>
  );
}

export function TaskDetailPage() {
  const { id = '' } = useParams();
  const task = useLoad(() => api.task(id), [id]);
  const { model, status } = useTaskStream(id, task.reload);
  const meta = useMeta();
  const summary = useLoad(() => api.summary(id), [id]);
  const [tab, setTab] = useState<InspectorTab>('diff');
  // B-071: the Flow tab reads the audit history and the flow definition (override JSON, or the named flow).
  const history = useLoad(() => api.history(id), [id]);
  const reloadHistory = history.reload;
  useEffect(() => {
    if (tab !== 'flow') return;
    const t = setTimeout(reloadHistory, 400);
    return () => clearTimeout(t);
  }, [model.lastId, tab, reloadHistory]);
  const flowName = task.data?.flowDef ? undefined : (task.data?.flow ?? 'standard');
  const flowDetail = useLoad(() => (flowName ? api.flowDetail(flowName, task.data?.projectId) : Promise.resolve(undefined)), [flowName, task.data?.projectId]);
  const [stopError, setStopError] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const atBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);

  // Follow the newest event while the reader is at the bottom; otherwise offer a "jump to latest" button.
  useEffect(() => {
    const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
    const onScroll = () => {
      atBottom.current = nearBottom();
      setShowJump(!atBottom.current);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    onScroll();
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [id]);
  useEffect(() => {
    if (atBottom.current) window.scrollTo({ top: document.documentElement.scrollHeight });
    else setShowJump(true);
  }, [model.lastId]);
  // The summary is derived from the audit log: refetch whenever the task changes state or round (D-98).
  const reloadSummary = summary.reload;
  useEffect(() => {
    reloadSummary();
  }, [model.state, model.iteration, reloadSummary]);
  const t = task.data;
  // B-083: a coordinator (D-154) reads its turn cap and open proposals from the board (D-155) while it is active.
  const coordProject = t && isCoordinator(t) && !isTerminal(t.state) ? t.projectId : null;
  const board = useLoad(() => (coordProject ? api.board(coordProject) : Promise.resolve(undefined)), [coordProject]);
  const reloadBoard = board.reload;
  useEffect(() => {
    if (!coordProject) return;
    reloadBoard();
    // Its sessions change state on their own streams: poll lightly, like the board.
    const timer = setInterval(reloadBoard, 5000);
    return () => clearInterval(timer);
  }, [coordProject, model.lastId, reloadBoard]);
  const boardCoord = board.data?.coordinators?.find((c) => c.taskId === t?.id);

  function inspect(next: InspectorTab) {
    setTab(next);
    if (window.innerWidth < 1000) document.querySelector('[data-testid="inspector"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function stop() {
    if (stopping) return;
    setStopping(true);
    setStopError(undefined);
    try {
      await api.stop(id);
    } catch (e) {
      // 409 means it already ended or PR creation began; the refreshed state says which
      if (!(e instanceof ApiError && e.status === 409)) setStopError(e instanceof Error ? e.message : String(e));
    } finally {
      task.reload();
      setStopping(false);
    }
  }

  if (task.error && !t) {
    return (
      <section className="page">
        <ErrorNote error={task.error} />
        <Link to="/">Back to sessions</Link>
      </section>
    );
  }
  if (!t) return <div className="empty">Loading…</div>;

  const live = !isTerminal(t.state);
  const coordinator = isCoordinator(t);
  const coordBadge = coordinator ? coordinatorBadge(t, boardCoord?.openProposals.length, boardCoord ? coordinatorAtCap(boardCoord) : false) : undefined;
  return (
    <section className="page" data-testid="task-detail" data-task-id={t.id}>
      <div className="page-head">
        <div className="grow">
          <div className="crumbs">
            <Link to="/">Sessions</Link> / <span className="muted">#{t.seq}</span>
          </div>
          <h1 className="task-title" data-testid="task-description-text">
            {t.description.split('\n')[0]}
          </h1>
        </div>
        <div className="page-actions">
          <StateBadge state={t.state} label={coordBadge ? coordBadge.label : outcomeLabel(t.state, { kind: t.prKind, url: t.prUrl })} />
          {!coordinator && <ForkButton task={t} />}
          {live && (
            <button className="btn danger" onClick={stop} disabled={stopping} data-testid="stop-button">
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
        </div>
      </div>
      <ErrorNote error={stopError} />

      {!coordinator && <Stepper steps={buildStepper(summary.data, model)} />}

      <div className="meta-bar small" data-testid="task-meta">
        <span>
          <span className="muted">Repo</span> {t.projectName}
        </span>
        {coordinator ? (
          <>
            <span className="chip" data-testid="task-kind">
              Coordinator (epic)
            </span>
            <span title="A session of this epic runs this flow unless the coordinator named another one for it.">
              <span className="muted">Flow of its sessions</span> <span data-testid="epic-session-flow">{t.flow ?? 'chosen per session'}</span>
            </span>
          </>
        ) : (
          <span>
            <span className="muted">Skill</span> {t.resolvedSkill ?? t.skill ?? (t.skill === null ? 'Auto' : 'none')}
          </span>
        )}
        <ForkedFrom task={t} />
        {currentModel(model) && (
          <span>
            <span className="muted">Model</span> <span className="chip" data-testid="task-model">{currentModel(model)}</span>
          </span>
        )}
        {coordinator ? (
          <span>
            <span className="muted">Turn</span> <span data-testid="task-iteration">{coordinatorTurnText(t.iteration, boardCoord?.maxTurns)}</span>
          </span>
        ) : (
          <span>
            <span className="muted">Round</span>{' '}
            <span data-testid="task-iteration">
              {t.iteration} / {roundCap(t)}
            </span>
          </span>
        )}
        {totalTokens(summary.data) > 0 && (
          <span data-testid="task-tokens">
            <span className="muted">Tokens</span> {formatTokens(totalTokens(summary.data))}
            {roleTokens(summary.data?.tokens.byRole, coordinator).map((r) => (
              <span key={r.role} className="muted" data-testid={`task-tokens-${r.role}`}>
                {' '}
                · {r.label} {formatTokens(r.tokens)}
              </span>
            ))}
            {(summary.data?.tokens.cache?.readTokens ?? 0) > 0 && (
              <span className="muted" data-testid="task-tokens-cached" title="Input the agents re-read from the prompt cache: every model call reads the conversation so far again. It counts a tenth in the token budget.">
                {' '}
                · {formatTokens(summary.data!.tokens.cache!.readTokens)} read from cache
              </span>
            )}
          </span>
        )}
        {budgetBar(budgetUsed(summary.data), t.effectiveBudgetCap) && <BudgetMeter used={budgetUsed(summary.data)} cap={t.effectiveBudgetCap} />}
        {!coordinator && (
        <span>
          <span className="muted">Approvals</span> <SessionApprovals task={t} onChanged={task.reload} />
        </span>
        )}
        {t.branch && (
          <span>
            <span className="muted">Branch</span> <span className="mono">{t.branch}</span>
          </span>
        )}
        {t.worktreePath && (
          <span className="worktree-path">
            <span className="muted">Worktree</span> <span className="mono" data-testid="worktree-path">{t.worktreePath}</span> <CopyButton text={t.worktreePath} />
          </span>
        )}
        <span>
          <span className="muted">Stream</span>{' '}
          <span data-testid="stream-status" data-status={status}>
            {!live || status === 'complete' ? 'complete' : status === 'live' ? 'live' : status === 'retrying' ? 'disconnected, retrying…' : 'connecting…'}
          </span>
        </span>
      </div>

      <div className={coordinator ? 'task-layout task-layout-single' : 'task-layout'}>
        <div className="task-main">
      {t.state === 'PR_CREATED' && t.prUrl && (
        <div className="alert alert-ok" data-testid="pr-result">
          {outcomeLabel(t.state, { kind: t.prKind, url: t.prUrl })}: {/^https?:\/\//.test(t.prUrl) ? (
            <a href={t.prUrl} target="_blank" rel="noreferrer" data-testid="pr-link">
              {t.prUrl}
            </a>
          ) : (
            <code data-testid="pr-link">{t.prUrl}</code>
          )}
        </div>
      )}
      {coordinator && coordinatorEndNote(t) && (
        <div className="alert alert-ok" data-testid="end-reason">
          {coordinatorEndNote(t)}
        </div>
      )}
      {(t.state === 'FAILED' || t.state === 'STOPPED') && !(coordinator && coordinatorEndNote(t)) && (
        <div className={`alert ${t.state === 'FAILED' ? 'alert-bad' : 'alert-wait'}`} data-testid="end-reason">
          {t.state === 'FAILED' ? 'Failed' : 'Stopped'}: {reasonLabel(t.endReason)}
          {t.endDetail ? ` (${relativeText(t.endDetail, model.worktree)})` : ''}
          <ErrorCard message={t.endDetail ?? ''} endReason={t.endReason} taskId={t.id} />
          {!coordinator && <ResumePanel task={t} onResumed={task.reload} tokensUsed={budgetUsed(summary.data)} />}
          {!coordinator && <RerunButton task={t} />}
        </div>
      )}
      <RerunOf task={t} />
      {canAskEnded(t) && <EndedAsk key={`${t.id}:${t.updatedAt}`} task={t} cost={askCost(summary.data)} onAnswered={summary.reload} />}
      {model.warnings.length > 0 && (
        <div className="alert alert-wait" data-testid="task-warnings">
          {model.warnings.map((w, i) => (
            <div key={i}>⚠️ {inlineCode(w)}</div>
          ))}
        </div>
      )}
      {depLabel(t) && (
        <div className="alert alert-wait" data-testid="task-dep-note">
          {depLabel(t)}
          {t.paused ? ': this session is paused at a step boundary and continues when they reach a PR.' : '.'}
        </div>
      )}
      {t.queued && <div className="alert alert-wait">{queuedNote(t)}</div>}

      {coordinator ? <CoordinatorSessionPanel c={boardCoord} task={t} sessions={t.children ?? []} onDecided={() => { reloadBoard(); task.reload(); }} /> : <Approvals task={t} onDone={task.reload} cost={askCost(summary.data)} onAnswered={summary.reload} />}

      <h2 className="section-title">Timeline</h2>
      <Timeline model={model} reviewer={meta.data?.reviewer} onInspect={inspect} />
        </div>
        {/* a coordinator has no diff, plan, gates or review: no inspector (its turn steps are in the timeline) */}
        {!coordinator && <Inspector model={model} plan={t.plan} reviewer={meta.data?.reviewer} tab={tab} onTab={setTab} taskId={t.id} flowSteps={stepsFromFlowDef(t.flowDef) ?? flowDetail.data?.flow.steps} flowEvents={history.data} />}
      </div>
      {showJump && live && (
        <div className="jump-bar">
          <button
            className="btn primary"
            data-testid="jump-latest"
            onClick={() => {
              atBottom.current = true;
              window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
            }}
          >
            Jump to latest ↓
          </button>
        </div>
      )}
    </section>
  );
}
