import { buildApp } from './app.js';

const port = Number(process.env.PORT) || 4317;
const host = '127.0.0.1';

const { app, ctx } = await buildApp({ logger: true });
await app.listen({ port, host });
if (ctx.fakeMode) app.log.warn(`FAKE MODE (${ctx.fakeMode}): agents are scripted, nothing real is called`);
app.log.info(`aidev listening on http://${host}:${port}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void app.close().finally(() => process.exit(0));
  });
}
