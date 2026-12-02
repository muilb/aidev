import { useState } from 'react';
import { Empty, ErrorNote, Page } from '../components';
import { useLoad } from '../hooks';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  formatAvgDuration,
  formatRunSummary,
  gateLabels,
  groupByProject,
  layerStatus,
  passRate,
  recentGlyph,
  selfTestHeadline,
  sortGates,
  type GateSortKey,
} from '../lib/harness';
import type { GateSelfTestResult, GateStat } from '../lib/types';

type TestState = { busy: true } | { busy?: false; result?: GateSelfTestResult; error?: string };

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
  const [sortKey, setSortKey] = useState<GateSortKey>('runs');
  const [dir, setDir] = useState<'asc' | 'desc'>('desc');
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const gates = stats.data?.gates ?? [];
  const layers = layerStatus({ denylistCount: settings.data?.denylist.length ?? 0, gateCount: gates.length, gatesLoaded: !!stats.data });
  const nameOf = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  const byProject = groupByProject(gates);

  function sortBy(key: GateSortKey) {
    if (key === sortKey) setDir(dir === 'asc' ? 'desc' : 'asc');
    else {
      setSortKey(key);
      setDir(key === 'gate' ? 'asc' : 'desc');
    }
  }

  async function test(g: GateStat) {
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

      <h2>Gate library</h2>
      <p className="muted">
        Statistics come from the audit log, so a gate appears after its first run. Test gate runs the fixtures in <code>.aidev/gates/fixtures/&lt;gate&gt;/</code> (pass/ and fail/).
      </p>
      <ErrorNote error={stats.error} />
      {stats.loading && !stats.data && <p className="muted">Loading...</p>}
      {stats.data && gates.length === 0 && <Empty>No gate has run yet. Run a task and its gates will show up here.</Empty>}
      {[...byProject.entries()].map(([pid, list]) => (
        <section key={pid} className="card" data-testid={`harness-project-${pid}`}>
          <h3 data-testid="harness-project-name">{nameOf(pid)}</h3>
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
                  return (
                    <tr key={k} data-testid={`harness-gate-${g.gate}`}>
                      <td>
                        <code>{g.gate}</code>
                      </td>
                      <td data-testid={`harness-gate-runs-${g.gate}`} title={formatRunSummary(g)}>
                        {g.runs}
                      </td>
                      <td data-testid={`harness-gate-fail-${g.gate}`} title={`pass rate ${passRate(g)}`}>
                        {g.fail}
                      </td>
                      <td>{formatAvgDuration(g.avgDurationMs)}</td>
                      <td>{formatDateTime(g.lastRunAt)}</td>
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
                        <button type="button" className="btn small" disabled={t?.busy} onClick={() => test(g)} data-testid={`harness-test-${g.gate}`}>
                          {t?.busy ? 'Testing...' : 'Test gate'}
                        </button>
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
        </section>
      ))}
    </Page>
  );
}
