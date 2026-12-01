import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { inlineCode } from './components';
import { parseDiff } from './lib/diff';
import { agentName, errorHint, formatDuration, formatTime, outcomeLabel, plural, formatTokens, iterationTitle, reasonLabel, stateLabel, summarizeToolInput } from './lib/format';
import type { AgentEntry, FindingView, GateResultView, TimelineItem, TimelineModel } from './lib/timeline';

const GATE_NAMES: Record<string, string> = {
  plan: 'G_PLAN · plan check',
  g1: 'G1 · quick checks and integrity',
  g2: 'G2 · full checks',
  g3: 'G3 · review verdict',
  g4: 'G4 · diff size',
};

const PHASE_NAMES: Record<string, string> = { plan: 'planning', implement: 'implementing', review: 'reviewing' };

const statusIcon = (s: string) => (s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⚠️');

export function HintLine({ message }: { message: string }) {
  const hint = errorHint(message);
  if (!hint) return null;
  return (
    <div className="small hint-line" data-testid="error-hint" data-kind={hint.kind}>
      {hint.text} {hint.link && <Link to={hint.link}>Open Settings</Link>}
    </div>
  );
}

function Findings({ findings }: { findings: FindingView[] }) {
  if (findings.length === 0) return <p className="muted small">No findings.</p>;
  return (
    <ul className="findings" data-testid="findings">
      {findings.map((f, i) => (
        <li key={i} data-testid="finding" data-severity={f.severity}>
          <span className={`sev sev-${f.severity}`}>{f.severity}</span>
          <span className="finding-msg">{f.message}</span>
          {(f.file || f.line > 0) && (
            <span className="mono muted small">
              {f.file}
              {f.line > 0 ? `:${f.line}` : ''}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function GateRow({ r }: { r: GateResultView }) {
  const has = r.findings.length > 0;
  const head = (
    <>
      <span className="gate-icon" aria-label={r.status}>
        {statusIcon(r.status)}
      </span>
      <strong>{r.gate}</strong>
      <span className="muted">{r.summary}</span>
      {r.durationMs !== undefined && <span className="muted small">{formatDuration(r.durationMs)}</span>}
      {has && <span className="muted small">{plural(r.findings.length, 'finding')}</span>}
    </>
  );
  return (
    <div className="gate-row" data-testid="gate-result" data-gate={r.gate} data-status={r.status}>
      {has ? (
        <details open={r.status === 'fail'}>
          <summary>{head}</summary>
          <Findings findings={r.findings} />
        </details>
      ) : (
        <div className="gate-head">{head}</div>
      )}
    </div>
  );
}

function AgentEntryView({ e }: { e: AgentEntry }) {
  switch (e.kind) {
    case 'message':
      return (
        <div className="entry entry-message" data-testid="agent-message">
          {e.text}
        </div>
      );
    case 'tool_call':
      return e.blocked ? (
        <div className="entry entry-blocked" data-testid="tool-call-blocked">
          <span className="chip chip-bad">blocked</span> <strong>{e.name}</strong> <span className="mono">{summarizeToolInput(e.input)}</span>
          <div className="small">{e.reason}</div>
        </div>
      ) : (
        <div className="entry entry-tool" data-testid="tool-call">
          <span className="chip">tool</span> <strong>{e.name}</strong> <span className="mono muted">{summarizeToolInput(e.input)}</span>
        </div>
      );
    case 'file_change':
      return (
        <div className="entry entry-file" data-testid="file-change">
          <span className="chip chip-ok">file</span> <span className="mono">{e.path}</span>
        </div>
      );
    case 'usage':
      return (
        <div className="entry muted small" data-testid="usage">
          {formatTokens(e.inputTokens)} tokens in · {formatTokens(e.outputTokens)} out
        </div>
      );
    case 'error':
      return (
        <div className="entry entry-error" data-testid="agent-error">
          <span className="chip chip-bad">error</span> {e.message}
          <HintLine message={e.message} />
        </div>
      );
    case 'done':
      return e.finalText ? (
        <details className="entry" data-testid="agent-final">
          <summary className="small muted">Final output</summary>
          <pre className="pre">{e.finalText}</pre>
        </details>
      ) : null;
  }
}

function DiffView({ patch, defaultOpen }: { patch: string; defaultOpen: boolean }) {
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

function ItemView({ item, latestDiffId, reviewer }: { item: TimelineItem; latestDiffId?: number; reviewer?: string }) {
  switch (item.kind) {
    case 'info':
      return (
        <div className="tl-note muted small" data-testid="timeline-item" data-kind="info">
          {inlineCode(item.title)}
          {item.detail && <span className="mono"> · {item.detail.length > 120 ? `${item.detail.slice(0, 119)}…` : item.detail}</span>}
        </div>
      );
    case 'state':
      return (
        <div className="tl-note muted small" data-testid="timeline-item" data-kind="state" data-to={item.to}>
          {stateLabel(item.from)} → <strong>{outcomeLabel(item.to, item.pr)}</strong>
          {item.reason && <> · {reasonLabel(item.reason)}</>}
          {item.detail && <> ({item.detail})</>}
        </div>
      );
    case 'agent': {
      const who = agentName(item.role, item.providerId, reviewer);
      return (
        <Card
          kind="agent"
          ts={item.ts}
          title={
            <>
              <strong>{who}</strong> <span className="muted">{PHASE_NAMES[item.phase] ?? item.phase}</span>
              {!item.finished && <span className="pulse" aria-label="running" />}
            </>
          }
          meta={<span className="chip">{item.providerId}</span>}
        >
          <div className="agent-output" data-testid="agent-output" data-role={item.role} data-phase={item.phase}>
            {item.entries.map((e, i) => (
              <AgentEntryView key={i} e={e} />
            ))}
            {item.entries.length === 0 && <div className="muted small">Waiting for output…</div>}
          </div>
          {item.prompt && (
            <details className="prompt">
              <summary className="small muted">Prompt</summary>
              <pre className="pre">{item.prompt}</pre>
            </details>
          )}
        </Card>
      );
    }
    case 'gate':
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
            {item.results.map((r, i) => (
              <GateRow key={i} r={r} />
            ))}
            {item.results.length === 0 && <div className="muted small">No gates configured for this stage.</div>}
          </div>
        </Card>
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
      return (
        <Card kind="diff" ts={item.ts} title="Diff" meta={`${plural(item.files.length, 'file')} · ${plural(item.linesChanged, 'line')} · `}>
          {item.truncated && <p className="alert alert-wait small">The diff was truncated because it is very large.</p>}
          <DiffView patch={item.patch} defaultOpen={item.id === latestDiffId} />
        </Card>
      );
    case 'review':
      return (
        <Card
          kind="review"
          ts={item.ts}
          tone={item.parseError ? 'bad' : item.verdict === 'pass' ? 'ok' : 'bad'}
          title={
            <>
              <span data-testid="review-by">Review by {agentName('reviewer', item.providerId, reviewer)}</span>{' '}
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
          {item.parseError ? <p className="small">{item.parseError}</p> : <Findings findings={item.findings} />}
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
          tone={item.approved ? 'ok' : 'bad'}
          ts={item.ts}
          title={`${item.approval === 'plan' ? 'Plan' : 'Pull request'} ${item.approved ? 'approved' : 'rejected'}`}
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
    case 'finished':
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
              {item.detail ? `: ${item.detail}` : ''}
            </p>
          )}
        </Card>
      );
  }
}

export function Timeline({ model, reviewer }: { model: TimelineModel; reviewer?: string }) {
  let latestDiffId: number | undefined;
  for (const s of model.sections) for (const i of s.items) if (i.kind === 'diff') latestDiffId = i.id;
  if (model.sections.length === 0) return <div className="empty">Waiting for events…</div>;
  return (
    <div className="timeline" data-testid="timeline">
      {model.sections.map((s) => (
        <section key={s.iteration} className="tl-section" data-testid="iteration-section" data-iteration={s.iteration}>
          <h3>{iterationTitle(s.iteration)}</h3>
          {s.items.map((item) => (
            <ItemView key={`${item.kind}-${item.id}`} item={item} latestDiffId={latestDiffId} reviewer={reviewer} />
          ))}
        </section>
      ))}
    </div>
  );
}
