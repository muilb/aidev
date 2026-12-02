import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ErrorNote, Page } from '../components';
import { useLoad } from '../hooks';
import { api } from '../lib/api';
import { fromParam, taskToFormValues } from '../lib/cloneTask';

export function NewTaskPage() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const projects = useLoad(() => api.projects());
  const skills = useLoad(() => api.skills());
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  const [skill, setSkill] = useState('auto');
  const [approvePlan, setApprovePlan] = useState(false);
  const [approvePR, setApprovePR] = useState(false);
  const [maxIterations, setMaxIterations] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const from = fromParam(params);
  const [fromNote, setFromNote] = useState<string>();
  useEffect(() => {
    if (!from) return;
    let cancelled = false;
    api
      .task(from)
      .then((t) => {
        if (cancelled) return;
        const v = taskToFormValues(t);
        setProjectId(v.projectId);
        setSkill(v.skill);
        setDescription(v.description);
        setApprovePlan(v.approvePlan);
        setApprovePR(v.approvePR);
        setMaxIterations(v.maxIterations);
        setFromNote(`Copied from task #${t.seq}. Change anything you like, then create the task.`);
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not load task ${from} to copy: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [from]);

  const list = projects.data ?? [];
  const selected = projectId || list[0]?.id || '';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const max = maxIterations.trim() === '' ? null : Number(maxIterations);
      if (max !== null && (!Number.isInteger(max) || max < 1)) throw new Error('Max iterations must be a whole number of at least 1');
      const { task } = await api.createTask({
        projectId: selected,
        description: description.trim(),
        skill: skill === 'auto' ? null : skill,
        approvePlan,
        approvePR,
        maxIterations: max,
      });
      nav(`/tasks/${task.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <Page title="New task">
      {projects.data && list.length === 0 ? (
        <div className="empty" data-testid="no-projects">
          Register a repository first on the <Link to="/projects">Projects</Link> page.
        </div>
      ) : (
        <form className="card stack" onSubmit={submit} data-testid="task-form">
          {fromNote && (
            <div className="alert alert-wait" data-testid="task-from-note">
              {fromNote}
            </div>
          )}
          <div className="form-row">
            <label className="grow">
              <span>Repository</span>
              <select data-testid="task-project-select" value={selected} onChange={(e) => setProjectId(e.target.value)} required>
                {list.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.path})
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Skill</span>
              <select data-testid="task-skill-select" value={skill} onChange={(e) => setSkill(e.target.value)}>
                <option value="auto">Auto (let aidev choose)</option>
                {skills.data?.skills.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="narrow">
              <span>Max iterations</span>
              <input
                data-testid="task-max-iterations"
                type="number"
                min={1}
                max={50}
                value={maxIterations}
                onChange={(e) => setMaxIterations(e.target.value)}
                placeholder="default"
              />
            </label>
          </div>
          {skill !== 'auto' && <p className="hint">{skills.data?.skills.find((s) => s.name === skill)?.description}</p>}

          <label>
            <span>Description</span>
            <textarea
              data-testid="task-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={6}
              placeholder="Describe what Claude should build or fix."
              required
            />
          </label>

          <fieldset className="checks">
            <legend>Approvals</legend>
            <label className="check">
              <input data-testid="task-approve-plan" type="checkbox" checked={approvePlan} onChange={(e) => setApprovePlan(e.target.checked)} />
              <span>
                Ask me to approve the plan
                <small>Pause after planning, before any code is written.</small>
              </span>
            </label>
            <label className="check">
              <input data-testid="task-approve-pr" type="checkbox" checked={approvePR} onChange={(e) => setApprovePR(e.target.checked)} />
              <span>
                Ask me to approve the pull request
                <small>Pause once all gates and the review pass, before pushing.</small>
              </span>
            </label>
          </fieldset>

          <ErrorNote error={error} />
          <div>
            <button className="btn primary" type="submit" disabled={busy || !selected || !description.trim()} data-testid="task-submit">
              Create task
            </button>
          </div>
        </form>
      )}
    </Page>
  );
}
