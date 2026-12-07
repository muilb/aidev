import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useLoad } from '../hooks';
import { api } from '../lib/api';
import { auditTypeOptions, formatDateTime, localInputToEndIso, localInputToIso, truncate } from '../lib/format';
import type { VerifyResult } from '../lib/types';

const PAGE = 50;

export function AuditPage() {
  const projects = useLoad(() => api.projects());
  const tasks = useLoad(() => api.tasks());
  const [taskId, setTaskId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [type, setType] = useState('');
  const [offset, setOffset] = useState(0);
  const [verify, setVerify] = useState<VerifyResult | { error: string } | 'running'>();

  const filter = { taskId, projectId, from: localInputToIso(from), to: localInputToEndIso(to), type };
  const page = useLoad(() => api.audit({ ...filter, limit: PAGE, offset }), [taskId, projectId, from, to, type, offset]);
  // B-107: the types the other filters leave, with counts. An older server has no such route: the filter is then hidden.
  const types = useLoad(() => api.auditTypes({ ...filter, type: undefined }), [taskId, projectId, from, to]);
  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setOffset(0);
  };

  async function runVerify() {
    setVerify('running');
    try {
      setVerify(await api.verifyAudit());
    } catch (e) {
      setVerify({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  const [auto, setAuto] = useState(false);
  const reloadPage = page.reload;
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(reloadPage, 4000);
    return () => clearInterval(t);
  }, [auto, reloadPage]);

  const total = page.data?.total ?? 0;
  return (
    <Page
      title="Audit log"
      actions={
        <>
          <button className="btn" onClick={() => { page.reload(); types.reload(); }} data-testid="audit-refresh-button">
            Refresh
          </button>
          <label className="check inline-check">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} data-testid="audit-auto-refresh" />
            <span>Auto-refresh</span>
          </label>
          <a className="btn" href={api.auditExportUrl(filter)} download="aidev-audit.jsonl" data-testid="audit-export-button">
            Export JSONL
          </a>
          <button className="btn" onClick={runVerify} disabled={verify === 'running'} data-testid="audit-verify-button">
            Verify chain
          </button>
        </>
      }
    >
      {verify && verify !== 'running' && (
        <div
          className={`alert ${'error' in verify ? 'alert-bad' : verify.ok ? 'alert-ok' : 'alert-bad'}`}
          role="status"
          data-testid="audit-verify-result"
          data-ok={'error' in verify ? 'false' : String(verify.ok)}
        >
          {'error' in verify
            ? `Verification failed: ${verify.error}`
            : verify.ok
              ? `Hash chain verified: ${verify.count} event${verify.count === 1 ? '' : 's'}, no tampering detected.`
              : `Chain broken at event #${verify.brokenAtId} (${verify.reason}) after ${verify.count} valid event${verify.count === 1 ? '' : 's'}.`}
        </div>
      )}

      <div className="card form-row" data-testid="audit-filters">
        <label>
          <span>Session</span>
          <select data-testid="audit-task-filter" value={taskId} onChange={(e) => reset(setTaskId)(e.target.value)}>
            <option value="">All sessions</option>
            {tasks.data?.map((t) => (
              <option key={t.id} value={t.id}>
                #{t.seq} {truncate(t.description.split('\n')[0] ?? '', 40)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Repository</span>
          <select data-testid="audit-repo-filter" value={projectId} onChange={(e) => reset(setProjectId)(e.target.value)}>
            <option value="">All repositories</option>
            {projects.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>From</span>
          <input data-testid="audit-from" type="datetime-local" value={from} onChange={(e) => reset(setFrom)(e.target.value)} />
        </label>
        <label>
          <span>To</span>
          <input data-testid="audit-to" type="datetime-local" value={to} onChange={(e) => reset(setTo)(e.target.value)} />
        </label>
        {types.data && (
          <label>
            <span>Type</span>
            <select data-testid="audit-type-filter" value={type} onChange={(e) => reset(setType)(e.target.value)}>
              <option value="">All types</option>
              {auditTypeOptions(types.data.types, type).map((t) => (
                <option key={t.type} value={t.type}>
                  {t.type} ({t.count})
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <ErrorNote error={page.error} />
      {page.data && page.data.events.length === 0 && <Empty>No audit events match these filters.</Empty>}
      {page.data && page.data.events.length > 0 && (
        <div className="card flush scroll-x">
          <table className="table audit-table" data-testid="audit-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Time</th>
                <th>Session</th>
                <th>Actor</th>
                <th>Type</th>
                <th>Payload</th>
              </tr>
            </thead>
            <tbody>
              {page.data.events.map((e) => (
                <tr key={e.id} data-testid="audit-row" data-event-id={e.id} data-type={e.type}>
                  <td className="muted nowrap" data-label="#">{e.id}</td>
                  <td className="small nowrap">{formatDateTime(e.ts)}</td>
                  <td className="small nowrap">{e.taskId ? <Link className="mono" to={`/tasks/${e.taskId}`}>{e.taskId.slice(0, 8)}</Link> : <span className="muted">-</span>}</td>
                  <td className="nowrap">
                    <span className="chip">{e.actor}</span>
                  </td>
                  <td className="mono small nowrap">{e.type}</td>
                  <td className="wrap">
                    <details>
                      <summary className="small muted payload-summary">{truncate(JSON.stringify(e.payload) ?? '', 140)}</summary>
                      <pre className="pre">{JSON.stringify(e.payload, null, 2)}</pre>
                      <div className="mono muted small">hash {e.hash}</div>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="pager">
        <button className="btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} data-testid="audit-prev">
          Newer
        </button>
        <span className="muted small" data-testid="audit-total" data-total={total}>
          {total === 0 ? '0 events' : `${offset + 1}–${Math.min(offset + PAGE, total)} of ${total}`} · newest first
        </span>
        <button className="btn" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} data-testid="audit-next">
          Older
        </button>
      </div>
    </Page>
  );
}
