import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { inlineCode } from './components';
import { inline, Markdown } from './Markdown';
import { parseDiff } from './lib/diff';
import { agentName, errorHint, truncate, formatDuration, formatTime, outcomeLabel, plural, formatTokens, iterationTitle, reasonLabel, stateLabel, summarizeToolInput, turnLabel, waitText } from './lib/format';
import { usageText } from './lib/budget';
import { compactItems, GUARD_LABEL, findingSources, relativePath, relativeText, resumedTitle, reviewTitle, reviewerOverrideText, summarizeTurn } from './lib/timeline';
import { itemDomId } from './lib/stepper';
import { coordinatorEndNote, readableCoordinatorOutput } from './lib/coordinator';
import type { InspectorTab } from './lib/timeline';
import type { AgentEntry, FindingView, GateResultView, TimelineItem, TimelineModel } from './lib/timeline';

export const GATE_NAMES: Record<string, string> = {
  plan: 'G_PLAN · plan check',
  g1: 'G1 · quick checks and integrity',
  g2: 'G2 · full checks',
  g3: 'G3 · review verdict',
  g4: 'G4 · diff size',
};

export const statusIcon = (s: string) => (s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⚠️');

export function HintLine({ message }: { message: string }) {
  const hint = errorHint(message);
  if (!hint) return null;
  return (
    <div className="small hint-line" data-testid="error-hint" data-kind={hint.kind}>
      {hint.text} {hint.link && <Link to={hint.link}>Open Settings</Link>}
    </div>
  );
}

/** Error card at the end of a failed task: explanation plus action buttons. */
export function ErrorCard({ message, endReason, taskId }: { message: string; endReason?: string | null; taskId: string }) {
  const hint = errorHint(message, { endReason, taskId });
  if (!hint) return null;
  return (
    <div className="hint-card" data-testid="error-hint" data-kind={hint.kind}>
      <div className="small">{hint.text}</div>
      {hint.actions.length > 0 && (
        <div className="row hint-actions">
          {hint.actions.map((a) => (
            <Link key={a.kind} to={a.to} className={`btn${a.kind === 'clone' ? ' primary' : ''}`} data-testid={`error-action-${a.kind}`}>
              {a.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

export function Findings({ findings, worktree }: { findings: FindingView[]; worktree?: string }) {
  if (findings.length === 0) return <p className="muted small">No findings.</p>;
  return (
    <ul className="findings" data-testid="findings">
      {findings.map((f, i) => (
        <li key={i} data-testid="finding" data-severity={f.severity}>
          <span className={`sev sev-${f.severity}`}>{f.severity}</span>
          <span className="finding-msg">{relativeText(f.message, worktree)}</span>
          {(f.file || f.line > 0) && (
            <span className="mono muted small">
              {f.file}
              {f.line > 0 ? `:${f.line}` : ''}
            </span>
          )}
          {findingSources(f) && (
            <span className="muted small" data-testid="finding-sources">
              {findingSources(f)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function GateChips({ results, onOpen, worktree }: { results: GateResultView[]; onOpen?: () => void; worktree?: string }) {
  const firstBad = results.findIndex((r) => r.status !== 'pass' && r.findings.length > 0);
  const [selected, setSelected] = useState<number | null>(firstBad >= 0 ? firstBad : null);
  const sel = selected !== null ? results[selected] : undefined;
  return (
    <>
      <div className="gate-chips">
        {results.map((r, i) => (
          <button
            key={i}
            type="button"
            className={`gate-chip gate-chip-${r.status}${selected === i ? ' is-selected' : ''}`}
            data-testid="gate-result"
            data-gate={r.gate}
            data-status={r.status}
            aria-expanded={onOpen ? undefined : selected === i}
            title={relativeText(r.summary, worktree)}
            onClick={() => (onOpen ? onOpen() : setSelected(selected === i ? null : i))}
          >
            <span aria-label={r.status}>{statusIcon(r.status)}</span> {r.gate}
            {r.findings.length > 0 && <span className="gate-chip-count">{r.findings.length}</span>}
          </button>
        ))}
      </div>
      {sel && !onOpen && (
        <div className="gate-detail">
          <div className="gate-head">
            <strong>{sel.gate}</strong>
            <span className="muted">{relativeText(sel.summary, worktree)}</span>
            {sel.durationMs !== undefined && <span className="muted small">{formatDuration(sel.durationMs)}</span>}
          </div>
          {sel.findings.length > 0 && <Findings findings={sel.findings} worktree={worktree} />}
        </div>
      )}
    </>
  );
}

function relToolInput(input: unknown, worktree?: string): string {
  return relativeText(summarizeToolInput(input), worktree);
}

function AgentEntryView({ e, worktree }: { e: AgentEntry; worktree?: string }) {
  switch (e.kind) {
    case 'message':
      return (
        // B-107: agents write Markdown (a plan, a summary of the round); shown as such, like the plan panels
        <div className="entry entry-message" data-testid="agent-message">
          <Markdown text={relativeText(e.text, worktree)} />
        </div>
      );
    case 'tool_call':
      return e.blocked ? (
        <div className="entry entry-blocked" data-testid="tool-call-blocked">
          <span className="chip chip-bad">blocked</span> <strong>{e.name}</strong> <span className="mono">{relToolInput(e.input, worktree)}</span>
          <div className="small">{e.reason && relativeText(e.reason, worktree)}</div>
        </div>
      ) : (
        <div className="entry entry-tool" data-testid="tool-call">
          <span className="chip">tool</span> <strong>{e.name}</strong> <span className="mono muted">{relToolInput(e.input, worktree)}</span>
        </div>
      );
    case 'file_change':
      return (
        <div className="entry entry-file" data-testid="file-change">
          <span className="chip chip-ok">file</span> <span className="mono">{relativePath(e.path, worktree)}</span>
        </div>
      );
    case 'usage':
      return (
        <div className="entry muted small" data-testid="usage">
          {usageText(e)}
        </div>
      );
    case 'error':
      return (
        <div className="entry entry-error" data-testid="agent-error">
          <span className="chip chip-bad">error</span> {relativeText(e.message, worktree)}
          <HintLine message={e.message} />
        </div>
      );
    case 'done':
      return e.finalText ? (
        <details className="entry" data-testid="agent-final">
          <summary className="small muted">Final output</summary>
          <pre className="pre">{relativeText(e.finalText, worktree)}</pre>
        </details>
      ) : null;
  }
}

export function DiffView({ patch, defaultOpen }: { patch: string; defaultOpen: boolean }) {
  const files = parseDiff(patch);
  if (files.length === 0) return <p className="muted small">The diff is empty.</p>;
  return (
    <div className="diff" data-testid="diff-viewer">
      {files.map((f, i) => (
        <details key={i} open={defaultOpen} className="diff-file" data-testid="diff-file">
          <summary>
            <span className="mono">{f.name}</span> <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
          </summary>
          <pre className="diff-body">
            {f.lines.map((l, j) => (
              <span key={j} className={`dl dl-${l.kind}`}>
                {l.text || ' '}
                {'\n'}
              </span>
            ))}
          </pre>
        </details>
      ))}
    </div>
  );
}

function Card({ kind, tone, title, meta, ts, children }: { kind: string; tone?: string; title: ReactNode; meta?: ReactNode; ts: string; children?: ReactNode }) {
  return (
    <article className={`tl-item tl-${kind} ${tone ? `tone-${tone}` : ''}`} data-testid="timeline-item" data-kind={kind}>
      <header>
        <div className="tl-title">{title}</div>
        <div className="tl-meta muted small">
          {meta}
          <time dateTime={ts}>{formatTime(ts)}</time>
        </div>
      </header>
      {children}
    </article>
  );
}

export type OnInspect = (tab: InspectorTab) => void;

function ItemView({ item, latestDiffId, reviewer, worktree, onInspect }: { item: TimelineItem; latestDiffId?: number; reviewer?: string; worktree?: string; onInspect?: OnInspect }) {
  const compact = !!onInspect;
  switch (item.kind) {
    case 'info':
      return (
        <div className="tl-note muted small" data-testid="timeline-item" data-kind="info">
          {inlineCode(item.title)}
          {item.detail && <span className="mono"> · {(() => { const d = relativeText(item.detail, worktree); return d.length > 120 ? `${d.slice(0, 119)}…` : d; })()}</span>}
        </div>
      );
    case 'state':
      return (
        <div className="tl-note muted small" data-testid="timeline-item" data-kind="state" data-to={item.to}>
          {stateLabel(item.from)} → <strong>{outcomeLabel(item.to, item.pr)}</strong>
          {item.reason && <> · {reasonLabel(item.reason)}</>}
          {item.detail && <> ({relativeText(item.detail, worktree)})</>}
        </div>
      );
    case 'agent': {
      const who = agentName(item.role, item.providerId, reviewer);
      const sum = summarizeTurn(item, worktree);
      if (compact && item.phase === 'review' && !sum.error) {
        return (
          <div className="tl-line" data-testid="timeline-item" data-kind="agent">
            <strong>{who}</strong> <span className="muted" data-testid="turn-label" title={turnLabel(item.phase, item.step).title}>{turnLabel(item.phase, item.step).text}</span>
            {!item.finished && <span className="pulse" aria-label="running" />}
            <span className="chip">{item.providerId}</span>
            {item.agent && <span className="chip" data-testid="agent-name" title="The agent this flow step names (agents.yaml)">@{item.agent}</span>}
            {item.model && <span className="chip" data-testid="agent-model">{item.model}</span>}
            <details className="turn-steps">
              <summary className="small muted">Steps ({item.entries.length})</summary>
              <div className="agent-output" data-testid="agent-output" data-role={item.role} data-phase={item.phase}>
                {item.entries.map((e, i) => (
                  <AgentEntryView key={i} e={e} worktree={worktree} />
                ))}
              </div>
            </details>
          </div>
        );
      }
      const tools = Object.entries(sum.toolCounts);
      const lastMessage = [...item.entries].reverse().find((e) => e.kind === 'message');
      const summaryText = sum.finalText || (lastMessage && lastMessage.kind === 'message' ? lastMessage.text : '');
      return (
        <Card
          kind="agent"
          tone={sum.error ? 'bad' : undefined}
          ts={item.ts}
          title={
            <>
              <strong>{who}</strong> <span className="muted" data-testid="turn-label" title={turnLabel(item.phase, item.step).title}>{turnLabel(item.phase, item.step).text}</span>
              {!item.finished && <span className="pulse" aria-label="running" />}
            </>
          }
          meta={
            <>
              {item.agent && <span className="chip" data-testid="agent-name" title="The agent this flow step names (agents.yaml)">@{item.agent}</span>}
              <span className="chip">{item.providerId}</span>
              {item.model && <span className="chip" data-testid="agent-model">{item.model}</span>}
            </>
          }
        >
          <div className="turn-summary" data-testid="turn-summary">
            {/* B-107: the token count shows for a turn that used no tool too (a question answered from the session's context) */}
            {(tools.length > 0 || sum.blockedCount > 0 || sum.usage.inputTokens > 0 || sum.usage.outputTokens > 0) && (
              <div className="turn-chips">
                {tools.map(([name, count]) => (
                  <span key={name} className="chip" data-testid="turn-tool-chip" data-tool={name}>
                    {name} ×{count}
                  </span>
                ))}
                {sum.blockedCount > 0 && (
                  <span className="chip chip-bad" data-testid="turn-blocked-chip">
                    blocked ×{sum.blockedCount}
                  </span>
                )}
                {(sum.usage.inputTokens > 0 || sum.usage.outputTokens > 0) && (
                  <span className="muted small" data-testid="turn-usage">
                    {usageText(sum.usage)}
                  </span>
                )}
              </div>
            )}
            {summaryText && (() => {
              // B-083: a coordinator turn answers with proposals JSON; show it as the board does, not as raw JSON.
              if (item.rejected)
                return (
                  <div className="turn-text small muted" data-testid="coordinator-turn-rejected">
                    <p>Rejected: not valid, asked again{item.rejected.attempt > 1 ? ` (attempt ${item.rejected.attempt})` : ''}</p>
                    {item.rejected.issues.length > 0 && (
                      <ul>
                        {item.rejected.issues.map((x, i) => (
                          <li key={i}>{x}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              const proposals = item.phase === 'coordinate' ? readableCoordinatorOutput(summaryText) : null;
              // B-107: agents answer in Markdown; the one-paragraph preview shows its bold and code as such, not as `**` and backticks
              if (!proposals) return <p className="turn-text small" data-testid="turn-text">{inline(truncate(relativeText(summaryText.replace(/\s+/g, ' ').trim(), worktree), 280))}</p>;
              if (proposals.length === 0) return <p className="turn-text small muted">No proposals this turn.</p>;
              return (
                <ul className="turn-text small" data-testid="coordinator-turn-proposals">
                  {proposals.map((p, i) => (
                    <li key={i} data-kind={p.kind}>
                      <strong>{p.title}</strong>
                      {p.lines.length > 0 && (
                        <ul>
                          {p.lines.map((l, j) => (
                            <li key={j}>{l}</li>
                          ))}
                        </ul>
                      )}
                      {p.rationale && <div className="muted">Why: {p.rationale}</div>}
                    </li>
                  ))}
                </ul>
              );
            })()}
            {sum.error && (
              <p className="small turn-error">
                <span className="chip chip-bad">error</span> {truncate(relativeText(sum.error, worktree), 280)}
              </p>
            )}
            {item.retry && (
              <p className="small alert alert-wait" data-testid="turn-retry">
                Temporary provider error, not the end of the session: aidev runs this turn again after a wait of {waitText(item.retry.waitMs)} (retry {item.retry.attempt} of {item.retry.retries}).
              </p>
            )}
            {sum.filesChanged.length > 0 && (
              <ul className="turn-files plain mono small" data-testid="turn-files">
                {sum.filesChanged.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            )}
          </div>
          <details className="turn-steps" open={!item.finished}>
            <summary className="small muted">Show steps ({item.entries.length})</summary>
            <div className="agent-output" data-testid="agent-output" data-role={item.role} data-phase={item.phase}>
              {item.entries.map((e, i) => (
                <AgentEntryView key={i} e={e} worktree={worktree} />
              ))}
              {item.entries.length === 0 && <div className="muted small">{item.interrupted ? 'Stopped before any output.' : 'Waiting for output…'}</div>}
            </div>
          </details>
          {item.prompt && !compact && (
            <details className="prompt">
              <summary className="small muted">Prompt</summary>
              <pre className="pre">{item.prompt}</pre>
            </details>
          )}
        </Card>
      );
    }
    case 'gate':
      if (compact) {
        return (
          <div className={`tl-line tone-${item.status === 'pass' ? 'ok' : item.status === 'fail' ? 'bad' : 'wait'}`} data-testid="gate-stage" data-stage={item.stage} data-status={item.status}>
            <strong className="gate-line-name">
              <span aria-hidden>{statusIcon(item.status)}</span> {GATE_NAMES[item.stage] ?? item.stage}
            </strong>
            {item.attempt > 1 && <span className="muted small">attempt {item.attempt}</span>}
            <GateChips results={item.results} onOpen={() => onInspect!('gates')} worktree={worktree} />
            {item.results.length === 0 && <span className="muted small">no gates configured</span>}
          </div>
        );
      }
      return (
        <Card
          kind="gate"
          tone={item.status === 'pass' ? 'ok' : item.status === 'fail' ? 'bad' : 'wait'}
          ts={item.ts}
          title={
            <>
              <span aria-hidden>{statusIcon(item.status)}</span> {GATE_NAMES[item.stage] ?? item.stage}
            </>
          }
          meta={item.attempt > 1 ? `attempt ${item.attempt} · ` : undefined}
        >
          <div data-testid="gate-stage" data-stage={item.stage} data-status={item.status}>
            <GateChips results={item.results} worktree={worktree} />
            {item.results.length === 0 && <div className="muted small">No gates configured for this stage.</div>}
          </div>
        </Card>
      );
    case 'guard':
      return (
        <Card kind="guard" tone="bad" ts={item.ts} title={<>Guard failed on {item.step}{item.agent ? ` (@${item.agent})` : ''}</>}>
          <div data-testid="step-guard" data-guard={item.guard} data-step={item.step}>
            <p className="small">
              <span className="chip" data-testid="step-guard-name">{item.guard}</span> {GUARD_LABEL[item.guard] ?? item.guard}. The turn&apos;s changes were discarded.
            </p>
            <ul className="plain mono small" data-testid="step-guard-files">
              {item.findings.map((f, i) => (
                <li key={i}>{f.file || f.message}</li>
              ))}
            </ul>
          </div>
        </Card>
      );
    case 'repro_locked':
      return (
        <details className="tl-note muted small" data-testid="timeline-item" data-kind="repro_locked">
          <summary>Reproduction locked: {plural(item.files.length, 'file')} cannot change in the fix step</summary>
          <ul className="plain mono small" data-testid="repro-locked-files">
            {item.files.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </details>
      );
    case 'restored':
      return (
        <details className="tl-note muted small" data-testid="timeline-item" data-kind="restored">
          <summary>
            Discarded {plural(item.discarded.length, 'file')} left by {item.stage === 'pr' ? 'the final check' : `gates (${item.stage.toUpperCase()})`}
          </summary>
          <ul className="plain mono small">
            {item.discarded.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </details>
      );
    case 'diff':
      if (item.files.length === 0 && item.patch.trim() === '') {
        return (
          <Card kind="diff" tone="bad" ts={item.ts} title="No changes were made in this round">
            <p className="small muted">The agent did not change any file, so this round counts as failed and the gates and the review were skipped.</p>
          </Card>
        );
      }
      if (compact) {
        return (
          <div className="tl-line" data-testid="timeline-item" data-kind="diff">
            <span className="chip">diff</span> {plural(item.files.length, 'file')} · {plural(item.linesChanged, 'line')}
            <button type="button" className="btn small-btn" data-testid="open-diff" onClick={() => onInspect!('diff')}>
              View diff
            </button>
          </div>
        );
      }
      return (
        <Card kind="diff" ts={item.ts} title="Diff" meta={`${plural(item.files.length, 'file')} · ${plural(item.linesChanged, 'line')} · `}>
          {item.truncated && <p className="alert alert-wait small">The diff was truncated because it is very large.</p>}
          <DiffView patch={item.patch} defaultOpen={item.id === latestDiffId} />
        </Card>
      );
    case 'review':
      if (compact) {
        return (
          <div className={`tl-line tone-${item.parseError || item.verdict !== 'pass' ? 'bad' : 'ok'}`} data-testid="timeline-item" data-kind="review">
            <span data-testid="review-by">{reviewTitle(item, agentName('reviewer', item.providerId, reviewer))}</span>{' '}
            {item.parseError ? (
              <span data-testid="review-verdict" data-verdict="error">
                ❌ could not be parsed
              </span>
            ) : (
              <span data-testid="review-verdict" data-verdict={item.verdict}>
                {item.verdict === 'pass' ? '✅ pass' : '❌ fail'}
              </span>
            )}{' '}
            <span className="muted small">
              {item.attempt > 1 ? `attempt ${item.attempt} · ` : ''}
              {plural(item.findings.length, 'finding')}
            </span>
            <button type="button" className="btn small-btn" data-testid="open-review" onClick={() => onInspect!('review')}>
              Open review
            </button>
          </div>
        );
      }
      return (
        <Card
          kind="review"
          ts={item.ts}
          tone={item.parseError ? 'bad' : item.verdict === 'pass' ? 'ok' : 'bad'}
          title={
            <>
              <span data-testid="review-by">{reviewTitle(item, agentName('reviewer', item.providerId, reviewer))}</span>{' '}
              {item.parseError ? (
                <span data-testid="review-verdict" data-verdict="error">
                  ❌ could not be parsed
                </span>
              ) : (
                <span data-testid="review-verdict" data-verdict={item.verdict}>
                  {item.verdict === 'pass' ? '✅ pass' : '❌ fail'}
                </span>
              )}
            </>
          }
          meta={item.attempt > 1 ? `attempt ${item.attempt} · ` : undefined}
        >
          {item.error && <p className="small">{relativeText(item.error, worktree)}</p>}
          {item.parseError ? <p className="small">{relativeText(item.parseError, worktree)}</p> : <Findings findings={item.findings} worktree={worktree} />}
        </Card>
      );
    case 'finding_check':
      return (
        <div className="tl-note muted small" data-testid="timeline-item" data-kind="finding_check">
          {item.resolved ? '✅' : '❌'} Finding {item.resolved ? 'addressed' : 'not addressed'}: {item.finding.message}
        </div>
      );
    case 'approval_wait':
      return (
        <Card kind="approval_wait" tone="wait" ts={item.ts} title={`Waiting for your approval of the ${item.approval === 'plan' ? 'plan' : 'pull request'}`} />
      );
    case 'approval':
      return (
        <Card
          kind="approval"
          tone={item.approved ? 'ok' : item.changes ? 'wait' : 'bad'}
          ts={item.ts}
          title={`${item.approval === 'plan' ? 'Plan' : 'Pull request'} ${item.approved ? 'approved' : item.changes ? 'sent back for changes' : 'rejected'}`}
        >
          {item.comment && <p className="small">“{item.comment}”</p>}
        </Card>
      );
    case 'pr':
      return (
        <Card kind="pr" tone="ok" ts={item.ts} title={outcomeLabel('PR_CREATED', { kind: item.prKind, url: item.url })}>
          {/^https?:\/\//.test(item.url) ? (
            <a href={item.url} target="_blank" rel="noreferrer" className="mono" data-testid="timeline-pr-link">
              {item.url}
            </a>
          ) : (
            <code data-testid="timeline-pr-link">{item.url}</code>
          )}
          {item.note && <p className="muted small">{item.note}</p>}
        </Card>
      );
    case 'resumed':
      return (
        <Card kind="resumed" tone="idle" ts={item.ts} title={resumedTitle(item)}>
          {item.note && (
            <p className="small" data-testid="resumed-note" style={{ whiteSpace: 'pre-wrap' }}>
              <span className="muted">Note: </span>
              {item.note}
            </p>
          )}
          {item.reviewer && reviewerOverrideText(item.reviewer) && (
            <p className="small" data-testid="resumed-reviewer">
              <span className="muted">Reviewer override: </span>
              {reviewerOverrideText(item.reviewer)}
            </p>
          )}
          {item.maxIterations !== undefined && (
            <p className="small muted">Max iterations: {item.maxIterations}</p>
          )}
        </Card>
      );
    case 'finished': {
      // real run (#8): a coordinator that finished normally reads "Coordinator done", not "Stopped" + the long reason
      const doneNote = coordinatorEndNote({ state: item.state, endReason: item.reason ?? null, endDetail: item.detail ?? null });
      if (doneNote)
        return (
          <Card kind="finished" tone="ok" ts={item.ts} title="Coordinator done" meta={`${plural(item.iterations, 'turn')} · `}>
            <p className="small">{doneNote}</p>
          </Card>
        );
      return (
        <Card
          kind="finished"
          tone={item.state === 'PR_CREATED' ? 'ok' : item.state === 'FAILED' ? 'bad' : 'idle'}
          ts={item.ts}
          title={`Task finished: ${outcomeLabel(item.state, item.pr)}`}
          meta={`${plural(item.iterations, 'iteration')} · `}
        >
          {item.reason && (
            <p className="small">
              {reasonLabel(item.reason)}
              {item.detail ? `: ${relativeText(item.detail, worktree)}` : ''}
            </p>
          )}
        </Card>
      );
    }
  }
}

function NotesGroup({ items, reviewer, worktree }: { items: TimelineItem[]; reviewer?: string; worktree?: string }) {
  return (
    <details className="tl-notes" data-testid="timeline-notes">
      <summary className="small muted">{plural(items.length, 'event')}</summary>
      <div className="tl-notes-body">
        {items.map((item) => (
          <ItemView key={`${item.kind}-${item.id}`} item={item} reviewer={reviewer} worktree={worktree} />
        ))}
      </div>
    </details>
  );
}

/**
 * `onInspect` switches to the compact transcript: diff, gate and review details live in the inspector (B-017) and the
 * transcript only links to them. Without it (the inspector's Logs tab) every detail is rendered inline.
 */
export function Timeline({ model, reviewer, onInspect }: { model: TimelineModel; reviewer?: string; onInspect?: OnInspect }) {
  let latestDiffId: number | undefined;
  for (const s of model.sections) for (const i of s.items) if (i.kind === 'diff') latestDiffId = i.id;
  if (model.sections.length === 0) return <div className="empty">Waiting for events…</div>;
  return (
    <div className="timeline" data-testid="timeline">
      {model.sections.map((s) => (
        <section key={s.iteration} className="tl-section" data-testid="iteration-section" data-iteration={s.iteration}>
          <h3>{iterationTitle(s.iteration)}</h3>
          {onInspect
            ? (() => {
                const segs = compactItems(s.items);
                const notes = segs.flatMap((seg) => (seg.kind === 'notes' ? seg.items : []));
                return (
                  <>
                    {notes.length > 0 && <NotesGroup items={notes} reviewer={reviewer} worktree={model.worktree} />}
                    {segs.map((seg) =>
                      seg.kind === 'item' ? (
                        <div key={`${seg.item.kind}-${seg.item.id}`} id={itemDomId(seg.item.id)}>
                          <ItemView item={seg.item} latestDiffId={latestDiffId} reviewer={reviewer} worktree={model.worktree} onInspect={onInspect} />
                        </div>
                      ) : null,
                    )}
                  </>
                );
              })()
            : s.items.map((item) => <ItemView key={`${item.kind}-${item.id}`} item={item} latestDiffId={latestDiffId} reviewer={reviewer} worktree={model.worktree} />)}
        </section>
      ))}
    </div>
  );
}
