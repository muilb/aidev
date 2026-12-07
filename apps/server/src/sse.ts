import type { FastifyReply, FastifyRequest } from 'fastify';

export interface SseConnection {
  send(msg: { id?: number | string; data: unknown }): void;
  /** Resolves callbacks registered with onClose(). */
  onClose(fn: () => void): void;
  close(): void;
  /** B-107: tell the client the stream is complete (`event: end`), then close. A close without it is a dropped connection. */
  end(): void;
}

const HEARTBEAT_MS = 15_000;

/** Take over the response as a Server-Sent Events stream. Heartbeats keep proxies from timing out. */
export function openSse(req: FastifyRequest, reply: FastifyReply, heartbeatMs = HEARTBEAT_MS, registry?: Set<SseConnection>): SseConnection {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  raw.write('retry: 2000\n: connected\n\n');
  let closed = false;
  const closers: (() => void)[] = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    registry?.delete(conn);
    for (const c of closers) {
      try {
        c();
      } catch {
        // ignore
      }
    }
  };
  const timer = setInterval(() => {
    if (!closed) raw.write(': hb\n\n');
  }, heartbeatMs);
  timer.unref();
  req.raw.on('close', cleanup);
  raw.on('close', cleanup);
  raw.on('error', cleanup);
  const conn: SseConnection = {
    send({ id, data }) {
      if (closed) return;
      raw.write(`${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    },
    onClose(fn) {
      if (closed) fn();
      else closers.push(fn);
    },
    close() {
      cleanup();
      raw.end();
    },
    end() {
      if (!closed) raw.write('event: end\ndata: {}\n\n');
      cleanup();
      raw.end();
    },
  };
  registry?.add(conn);
  return conn;
}
