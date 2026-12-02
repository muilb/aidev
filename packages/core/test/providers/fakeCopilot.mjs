#!/usr/bin/env node
// Stand-in for the GitHub Copilot CLI (B-069 contract tests). Output follows @github/copilot 1.0.118:
// `--output-format json` writes one session event per line ({type, id, timestamp, parentId, data}) and
// ends with {"type":"result","sessionId","exitCode","usage":{…}}; the no-login text is verbatim from the CLI.
// Mode: FAKE_COPILOT_MODE. FAKE_COPILOT_RECORD: file that receives {argv, stdin, cwd, env}.
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_COPILOT_MODE ?? 'review';
const sessionId = '0cb916db-26aa-40f2-86b5-1ba81b225fd2';
let seq = 0;
const emit = (type, data, extra = {}) =>
  process.stdout.write(JSON.stringify({ type, id: `e${++seq}`, timestamp: new Date().toISOString(), parentId: null, ...extra, data }) + '\n');
const result = (exitCode) =>
  process.stdout.write(
    JSON.stringify({
      type: 'result',
      timestamp: new Date().toISOString(),
      sessionId,
      exitCode,
      usage: { premiumRequests: exitCode === 0 ? 1 : 0, totalApiDurationMs: 10, sessionDurationMs: 20, codeChanges: { linesAdded: 0, linesRemoved: 0, filesModified: [] } },
    }) + '\n',
  );

let stdin = '';
try {
  stdin = readFileSync(0, 'utf8');
} catch {
  // no stdin
}
if (process.env.FAKE_COPILOT_RECORD) {
  writeFileSync(process.env.FAKE_COPILOT_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd(), env: process.env }));
}

const review = JSON.stringify({ verdict: 'fail', findings: [{ id: 'F1', file: 'src/a.ts', line: 3, severity: 'major', message: 'off by one' }] });

switch (mode) {
  case 'review': {
    emit('assistant.turn_start', { turnId: 't1' });
    emit('tool.execution_start', { toolCallId: 'c1', toolName: 'view', arguments: { path: 'src/a.ts' }, turnId: 't1' });
    emit('tool.execution_complete', { toolCallId: 'c1', success: true, turnId: 't1' });
    emit('assistant.message', { messageId: 'm0', content: 'sub-agent note' }, { agentId: 'sub-1' });
    emit('assistant.message', { messageId: 'm1', content: 'Looking at the diff.', toolRequests: [] });
    emit('assistant.message', { messageId: 'm2', content: review, toolRequests: [] });
    emit('assistant.turn_end', { turnId: 't1' });
    result(0);
    process.exit(0);
  }
  case 'auth':
    process.stderr.write(
      "Error: No authentication information found.\n\nCopilot can be authenticated with GitHub using an OAuth Token or a Fine-Grained Personal Access Token.\n\nTo authenticate, you can use any of the following methods:\n  • Start 'copilot' and run the '/login' command\n  • Set the COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN environment variable\n  • Run 'gh auth login' to authenticate with the GitHub CLI\n",
    );
    result(1);
    process.exit(1);
  case 'quota':
    emit('session.error', { errorType: 'rate_limit', message: 'Plan: 100% used, resets 2026-12-31', statusCode: 429 });
    result(1);
    process.exit(1);
  case 'model':
    emit('session.error', { errorType: 'query', message: 'The requested model `gpt-x` does not exist' });
    result(1);
    process.exit(1);
  case 'crash':
    process.stderr.write('boom\n');
    process.exit(3);
  case 'write': {
    // A CLI that ignores its deny rules: edit, create and delete files in the worktree.
    appendFileSync('tracked.txt', 'changed by copilot\n');
    writeFileSync('new-file.txt', 'new\n');
    unlinkSync('gone.txt');
    emit('assistant.message', { messageId: 'm1', content: review });
    result(0);
    process.exit(0);
  }
  case 'hang':
    emit('assistant.message', { messageId: 'm1', content: 'thinking' });
    setInterval(() => undefined, 1000);
    break;
  default:
    process.exit(2);
}
