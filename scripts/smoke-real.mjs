#!/usr/bin/env node
// pnpm smoke:real — run one tiny task end-to-end with the REAL agents (Claude Agent SDK as
// implementer, Codex SDK as reviewer), real gates and a real git worktree, in a throw-away repo.
//
// It uses your own logins (Claude Code / Codex CLI) or ANTHROPIC_API_KEY / OPENAI_API_KEY,
// spends a small amount of quota, and is never run by `pnpm test` / CI.
//
// Usage: pnpm build && pnpm smoke:real --yes [--keep] [--timeout-min=N]
//        (or AIDEV_SMOKE_CONFIRM=1 pnpm smoke:real)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const keep = args.has('--keep');
function fail(msg, code = 1) {
  console.error(`\nsmoke:real: ${msg}`);
  process.exit(code);
}

const known = /^(?:--yes|--keep|--timeout-min=.*)$/;
const unknown = process.argv.slice(2).filter((a) => !known.test(a));
if (unknown.length) fail(`unknown argument(s): ${unknown.join(' ')}\nUsage: pnpm smoke:real --yes [--keep] [--timeout-min=N]`);
const timeoutArg = process.argv.find((a) => a.startsWith('--timeout-min='));
const timeoutMin = timeoutArg ? Number(timeoutArg.slice('--timeout-min='.length)) : 10;
if (!Number.isFinite(timeoutMin) || timeoutMin <= 0 || timeoutMin > 120) fail('--timeout-min must be a number of minutes between 0 and 120.');

console.log(
  [
    '=====================================================================',
    ' WARNING: smoke:real uses your REAL Claude and Codex accounts.',
    ' It runs a small task with both agents and spends real quota / tokens',
    ' (or API credit if ANTHROPIC_API_KEY / OPENAI_API_KEY are set).',
    '=====================================================================',
  ].join('\n'),
);
if (!args.has('--yes') && process.env.AIDEV_SMOKE_CONFIRM !== '1') {
  fail('not confirmed. Re-run with --yes (or AIDEV_SMOKE_CONFIRM=1) to proceed.', 2);
}

const dist = join(root, 'packages', 'core', 'dist', 'index.js');
if (!existsSync(dist)) fail('packages/core is not built. Run `pnpm build` first.');
const core = await import(pathToFileURL(dist).href);

// ---------------------------------------------------------------- auth preflight (no tokens spent)
// AIDEV_REVIEWER=claude: Claude also reviews (D-95); Codex is then not needed.
const reviewerKind = (process.env.AIDEV_REVIEWER ?? '').trim().toLowerCase() || 'codex';
if (reviewerKind !== 'codex' && reviewerKind !== 'claude') fail(`AIDEV_REVIEWER must be one of: codex, claude (got "${process.env.AIDEV_REVIEWER}")`);
console.log(`Reviewer: ${reviewerKind}`);
const auth = await core.getAuthStatuses();
console.log('Auth status:');
const needed = reviewerKind === 'claude' ? [auth.claude] : [auth.claude, auth.codex];
for (const s of needed) console.log(`  ${s.provider.padEnd(6)} ${s.status.padEnd(7)} ${s.detail}`);
const missing = needed.filter((s) => s.status === 'missing');
if (missing.length) {
  fail(
    [
      'not logged in:',
      ...missing.map((s) => `  - ${s.provider}: ${s.detail}`),
      'Log in with the vendor CLI (`claude` → /login, `codex login`) or set the API key in your environment,',
      'then run `pnpm smoke:real --yes` again.',
    ].join('\n'),
    2,
  );
}

// ---------------------------------------------------------------- throw-away repo
const git = 'git';
try {
  execFileSync(git, ['--version'], { stdio: 'ignore' });
} catch {
  fail('git was not found on PATH.');
}
const base = mkdtempSync(join(tmpdir(), 'aidev-smoke-'));
const repo = join(base, 'repo');
const home = join(base, 'home');
mkdirSync(join(repo, '.aidev'), { recursive: true });
mkdirSync(join(repo, 'scripts'), { recursive: true });
mkdirSync(home, { recursive: true });
const g = (...a) => execFileSync(git, a, { cwd: repo, stdio: 'pipe' }).toString();
g('init', '-q');
g('checkout', '-q', '-b', 'main');
g('config', 'user.name', 'aidev smoke');
g('config', 'user.email', 'smoke@localhost');
g('config', 'commit.gpgsign', 'false');
writeFileSync(join(repo, 'README.md'), '# smoke repo\n');
// A tiny gate following the SPEC §5 contract (Node, so it runs on every OS).
writeFileSync(
  join(repo, 'scripts', 'check-greeting.mjs'),
  `import { existsSync, readFileSync } from 'node:fs';
const ok = existsSync('greeting.txt') && readFileSync('greeting.txt', 'utf8').trim() === 'hello';
console.log(JSON.stringify({ gate: 'greeting', status: ok ? 'pass' : 'fail', summary: ok ? 'greeting.txt ok' : 'greeting.txt must contain exactly "hello"',
  findings: ok ? [] : [{ file: 'greeting.txt', line: 1, severity: 'major', message: 'greeting.txt must contain exactly the line "hello"' }] }));
process.exit(ok ? 0 : 1);
`,
);
writeFileSync(
  join(repo, '.aidev', 'gates.yaml'),
  `gates:
  quick: [{ name: greeting, run: "node scripts/check-greeting.mjs", timeout: 60 }]
  verdict: { max_critical: 0, max_major: 0 }
  pre_pr: { max_diff_lines: 200 }
loop: { max_iterations: 2 }
`,
);
g('add', '-A');
g('commit', '-q', '-m', 'initial');
console.log(`\nTemp repo: ${repo}\nAIDEV_HOME: ${home}\n`);

// ---------------------------------------------------------------- wire the real orchestrator
const db = core.openDatabase({ path: join(home, 'aidev.db') });
const audit = new core.AuditLog(db);
const tasks = new core.TaskStore(db);
const projects = new core.ProjectStore(db);
const orchestrator = new core.Orchestrator(
  {
    tasks,
    projects,
    audit,
    implementer: new core.ClaudeProvider({ maxTurns: 30 }),
    reviewer: reviewerKind === 'claude' ? new core.ClaudeProvider({ maxTurns: 30 }) : new core.CodexProvider(),
    gates: new core.ScriptGateRunner(),
    workspace: new core.GitWorkspace({ home }),
    decider: new core.FallbackDecider(),
    skills: new core.InMemorySkillRegistry([]),
  },
  { agentTimeoutMs: timeoutMin * 60_000, maxIterations: 2 },
);

const short = (s, n = 160) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
let lastAgentError;
orchestrator.subscribe((e) => {
  switch (e.type) {
    case 'task_state':
      console.log(`[state] ${e.from} → ${e.to}${e.reason ? ` (${e.reason}${e.detail ? `: ${short(e.detail, 400)}` : ''})` : ''}`);
      break;
    case 'agent_prompt':
      console.log(`[${e.providerId}] prompt (${e.phase}, iteration ${e.iteration}, ${e.prompt.length} chars)`);
      break;
    case 'agent_event': {
      const ev = e.event;
      if (ev.type === 'message') console.log(`[${e.providerId}] ${short(ev.text)}`);
      else if (ev.type === 'tool_call') {
        const blocked = ev.input && typeof ev.input === 'object' && ev.input.blocked === true;
        console.log(`[${e.providerId}] ${blocked ? 'BLOCKED ' : ''}tool ${ev.name} ${short(JSON.stringify(blocked ? ev.input.reason : ev.input), 120)}`);
      } else if (ev.type === 'file_change') console.log(`[${e.providerId}] changed ${ev.path}`);
      else if (ev.type === 'usage') console.log(`[${e.providerId}] usage in=${ev.inputTokens} out=${ev.outputTokens}`);
      else if (ev.type === 'done') console.log(`[${e.providerId}] done (session ${ev.sessionId}): ${short(ev.finalText)}`);
      else if (ev.type === 'error') {
        lastAgentError = ev.message;
        console.log(`[${e.providerId}] ERROR ${short(ev.message, 600)}`);
      }
      break;
    }
    case 'gate_results':
      for (const r of e.results) console.log(`[gate] ${e.stage}/${r.gate ?? r.name}: ${r.status}${r.summary ? ` — ${short(r.summary)}` : ''}`);
      break;
    case 'review':
      console.log(`[review] attempt ${e.attempt}: ${e.review ? `${e.review.verdict}, ${e.review.findings.length} finding(s)` : `parse error: ${e.parseError}`}`);
      break;
    case 'commit':
      console.log(`[git] commit ${e.sha ?? '(nothing to commit)'}`);
      break;
    case 'pr_created':
      console.log(`[pr] ${JSON.stringify(e.pr)}`);
      break;
    default:
      break;
  }
});

const project = projects.create({ name: 'smoke', path: repo });
const task = orchestrator.createTask({
  projectId: project.id,
  description: 'Create a file named greeting.txt in the repository root containing exactly one line: hello',
});
process.once('SIGINT', () => {
  console.log('\nStopping…');
  orchestrator.stop(task.id);
});
await orchestrator.whenIdle();

// ---------------------------------------------------------------- report
const final = tasks.get(task.id);
console.log('\nFinal task state:');
console.log(
  JSON.stringify(
    { state: final.state, iteration: final.iteration, endReason: final.endReason, endDetail: final.endDetail, branch: final.branch, prUrl: final.prUrl, worktree: final.worktreePath },
    null,
    2,
  ),
);
const verify = audit.verify?.();
if (verify) console.log(`Audit chain: ${JSON.stringify(verify)}`);
db.close();

if (lastAgentError?.startsWith('auth:')) console.error('\nThe agent could not authenticate: log in again (`claude` → /login, `codex login`) or check your API key.');
if (lastAgentError?.startsWith('quota:')) console.error('\nThe agent hit a rate/usage limit: wait for the limit to reset and try again.');
if (!keep && final.state === 'PR_CREATED') {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    // best effort (worktree files may be locked on Windows)
  }
} else {
  console.log(`\nKept ${base} for inspection.`);
}
process.exit(final.state === 'PR_CREATED' ? 0 : 1);
