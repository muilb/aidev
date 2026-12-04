import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useBoardEvents, useLoad } from '../hooks';
import { FlowDiagram } from '../board/FlowDiagram';
import { boardEpics } from '../lib/boardLayout';
import { groupBoard } from '../lib/boardNeeds';
import type { BoardPanelsData } from '../lib/boardPanels';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  fixtureLabel,
  formatAvgDuration,
  formatGateSource,
  formatRunSummary,
  gateLabels,
  groupByProject,
  type HarnessGate,
  layerStatus,
  mergeHarnessGates,
  passRate,
  recentGlyph,
  selfTestHeadline,
  sortGates,
  type GateSortKey,
} from '../lib/harness';
import type { GateDef, GateSelfTestResult } from '../lib/types';

type TestState = { busy: true } | { busy?: false; result?: GateSelfTestResult; error?: string };

/** Gates.yaml of one project; `error` when the file is invalid (422) or unreadable. */
interface ProjectDefs {
  projectId: string;
  gates: GateDef[];
  error?: string;
}

const COLUMNS: { key: GateSortKey; label: string }[] = [
  { key: 'gate', label: 'Gate' },
  { key: 'runs', label: 'Runs' },
  { key: 'fail', label: 'Fail' },
  { key: 'avgDuration', label: 'Avg time' },
  { key: 'lastRun', label: 'Last run' },
];

export function HarnessPage() {
  const stats = useLoad(() => api.gateStats());
  const projects = useLoad(() => api.projects());
  const settings = useLoad(() => api.settings());
  const defs = useLoad(async (): Promise<ProjectDefs[]> => {
    const list = await api.projects();
    return Promise.all(
      list.map(async (p): Promise<ProjectDefs> => {
        try {
          return { projectId: p.id, gates: (await api.gateDefs(p.id)).gates };
        } catch (e) {
          return { projectId: p.id, gates: [], error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
  });
  // B-105 (D-171): the live flow diagram ("How it works") moved here from the Live board. A click on a card goes to the board.
  const board = useLoad(() => api.board());
  useBoardEvents(board.reload);
  const navigate = useNavigate();
  const { hash } = useLocation();
  const flowReady = !!board.data;
  useEffect(() => {
    if (hash === '#how-it-works' && flowReady) document.getElementById('how-it-works')?.scrollIntoView({ block: 'start' });
  }, [hash, flowReady]);
  const [sortKey, setSortKey] = useState<GateSortKey>('runs');
  const [dir, setDir] = useState<'asc' | 'desc'>('desc');
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const rows = mergeHarnessGates(defs.data ?? [], stats.data?.gates ?? []);
  const layers = layerStatus({ denylistCount: settings.data?.denylist.length ?? 0, gateCount: stats.data?.gates.length ?? 0, gatesLoaded: !!stats.data });
  const nameOf = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  const byProject = groupByProject(rows);
  const defErrors = new Map((defs.data ?? []).filter((d) => d.error).map((d) => [d.projectId, d.error!]));
  const projectIds = [...new Set([...byProject.keys(), ...defErrors.keys()])];
  const loaded = !!stats.data && !!defs.data;

  function sortBy(key: GateSortKey) {
    if (key === sortKey) setDir(dir === 'asc' ? 'desc' : 'asc');
    else {
      setSortKey(key);
      setDir(key === 'gate' ? 'asc' : 'desc');
    }
  }

  async function test(g: Pick<HarnessGate, 'projectId' | 'gate'>) {
    const k = `${g.projectId}/${g.gate}`;
    setTests((t) => ({ ...t, [k]: { busy: true } }));
    try {
      const result = await api.testGate(g.projectId, g.gate);
      setTests((t) => ({ ...t, [k]: { result } }));
    } catch (e) {
      setTests((t) => ({ ...t, [k]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  }

  return (
    <Page title="Harness">
      <section className="card" data-testid="harness-layers">
        <ol className="harness-layers">
          {layers.map((l) => (
            <li key={l.id} className="harness-layer" data-testid={`harness-layer-${l.id}`}>
              <span className="harness-layer-id">{l.id}</span>
              <div>
                <strong>{l.title}</strong>
                {l.status && (
                  <span className="badge tone-idle" data-testid={`harness-layer-status-${l.id}`}>
                    {l.status}
                  </span>
                )}
                <div className="muted">{l.description}</div>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <h2 id="how-it-works">How it works</h2>
      <p className="muted">
        The coordinator proposes, the harness enforces, you approve. Live: a dot moves along a line only while something happens there. Click a session to see it on the{' '}
        <a href="/board" onClick={(e) => (e.preventDefault(), navigate('/board'))}>
          Live board
        </a>
        .
      </p>
      <ErrorNote error={board.error} />
      {board.data && (
        <div className="harness-flow" data-testid="harness-flow">
          <FlowDiagram
            b={board.data as typeof board.data & BoardPanelsData}
            epics={boardEpics(board.data)}
            groups={groupBoard(board.data.sessions, [], board.data.coordinators ?? [])}
            selectedId={null}
            onSelect={(taskId) => {
              const seq = board.data?.sessions.find((s) => s.taskId === taskId)?.seq;
              navigate(seq ? `/board?s=${seq}` : '/board');
            }}
          />
        </div>
      )}

      <h2>Gate library</h2>
      <p className="muted">
        Gates come from <code>.aidev/gates.yaml</code> (working copy), statistics from the audit log. A defined gate shows with 0 runs until it runs. Test gate runs the fixtures in{' '}
        <code>.aidev/gates/fixtures/&lt;gate&gt;/</code> (pass/ and fail/).
      </p>
      <ErrorNote error={stats.error} />
      <ErrorNote error={defs.error} />
      {stats.loading && !stats.data && <p className="muted">Loading...</p>}
      {loaded && rows.length === 0 && <Empty>No gate is configured or has run yet. Add gates to .aidev/gates.yaml and run a session.</Empty>}
      {projectIds.map((pid) => {
        const list = byProject.get(pid) ?? [];
        const defError = defErrors.get(pid);
        return (
          <section key={pid} className="card" data-testid={`harness-project-${pid}`}>
            <h3 data-testid="harness-project-name">{nameOf(pid)}</h3>
            {defError && (
              <div className="alert alert-bad" data-testid={`harness-defs-error-${pid}`}>
                {defError}
              </div>
            )}
            {!defError && list.length === 0 && <p className="muted">No gates.</p>}
            {list.length > 0 && (
              <div className="table-wrap">
                <table className="table" data-testid="harness-gates-table">
                  <thead>
                    <tr>
                      {COLUMNS.map((c) => (
                        <th key={c.key}>
                          <button type="button" className="th-sort" onClick={() => sortBy(c.key)} data-testid={`harness-sort-${c.key}`}>
                            {c.label}
                            {sortKey === c.key ? (dir === 'asc' ? ' ^' : ' v') : ''}
                          </button>
                        </th>
                      ))}
                      <th>Stage</th>
                      <th>Source</th>
                      <th>History</th>
                      <th>Labels</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {sortGates(list, sortKey, dir).map((g) => {
                      const k = `${g.projectId}/${g.gate}`;
                      const t = tests[k];
                      const head = t && !t.busy && t.result ? selfTestHeadline(t.result) : undefined;
                      const def = g.def ?? null;
                      return (
                        <tr key={k} data-testid={`harness-gate-${g.gate}`}>
                          <td className="nowrap">
                            <code>{g.gate}</code>
                          </td>
                          <td data-testid={`harness-gate-runs-${g.gate}`} title={formatRunSummary(g)}>
                            {g.runs}
                          </td>
                          <td data-testid={`harness-gate-fail-${g.gate}`} title={`pass rate ${passRate(g)}`}>
                            {g.fail}
                          </td>
                          <td>{formatAvgDuration(g.avgDurationMs)}</td>
                          <td>{g.lastRunAt ? formatDateTime(g.lastRunAt) : '-'}</td>
                          <td data-testid={`harness-gate-stage-${g.gate}`}>{def ? def.stage : <span className="muted">-</span>}</td>
                          <td>
                            {def ? (
                              <>
                                <code data-testid={`harness-gate-source-${g.gate}`}>{formatGateSource(def)}</code>
                                <div className="muted" data-testid={`harness-gate-fixtures-${g.gate}`}>
                                  {fixtureLabel(def.hasFixtures)}
                                </div>
                              </>
                            ) : (
                              <span className="muted" data-testid={`harness-gate-internal-${g.gate}`}>
                                not in gates.yaml
                              </span>
                            )}
                          </td>
                          <td>
                            <span className="gate-recent" data-testid={`harness-gate-recent-${g.gate}`}>
                              {g.recent.map((s, i) => (
                                <span key={i} className={`recent-${s}`} title={s}>
                                  {recentGlyph(s)}
                                </span>
                              ))}
                            </span>
                          </td>
                          <td>
                            {gateLabels(g).map((l) => (
                              <span key={l} className={`badge tone-${l === 'flaky' ? 'wait' : 'ok'}`} data-testid={`harness-label-${l}-${g.gate}`}>
                                {l}
                              </span>
                            ))}
                          </td>
                          <td>
                            {def && (
                              <button type="button" className="btn small" disabled={t?.busy} onClick={() => test(g)} data-testid={`harness-test-${g.gate}`}>
                                {t?.busy ? 'Testing...' : 'Test gate'}
                              </button>
                            )}
                            {t && !t.busy && t.error && (
                              <div className="alert alert-bad" data-testid={`harness-test-error-${g.gate}`}>
                                {t.error}
                              </div>
                            )}
                            {head && t && !t.busy && t.result && (
                              <div data-testid={`harness-test-result-${g.gate}`} data-status={t.result.status}>
                                <span className={`badge tone-${head.tone}`}>{head.text}</span>
                                <ul className="harness-cases">
                                  {t.result.cases.map((c) => (
                                    <li key={c.kind} data-testid={`harness-test-case-${g.gate}-${c.kind}`} data-ok={c.ok}>
                                      {c.kind}/: expected {c.expected}, got {c.actual ?? 'not run'} - {c.summary}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
    </Page>
  );
}
