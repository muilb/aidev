import { buildApp } from './app.js';

const port = Number(process.env.PORT) || 4317;
const host = '127.0.0.1';

const { app, ctx } = await buildApp({ logger: true, port });
await app.listen({ port, host });
if (ctx.fakeMode) {
  app.log.warn(`FAKE MODE (${ctx.fakeMode}): agents are scripted. Gates, git worktrees, the database and the audit log are real; the decider is the local fallback, gh is disabled, and branches are only pushed to remotes that are local paths.`);
}
if (ctx.reviewer === 'claude') {
  app.log.warn('Default reviewer is Claude (AIDEV_REVIEWER or Settings): Claude also reviews (separate read-only session). A different vendor is a stronger check (D-95).');
}
app.log.info(`aidev listening on http://${host}:${port}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void app.close().finally(() => process.exit(0));
  });
}
