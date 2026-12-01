/** D-15: the API is for the local UI only. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Localhost origin whose port is one of `allowedPorts` (the server's own port, the Vite dev port). */
export function isLocalOrigin(origin: string, allowedPorts: ReadonlySet<number>): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!LOCAL_HOSTS.has(u.hostname)) return false;
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return allowedPorts.has(port);
  } catch {
    return false;
  }
}

/** `Host` header value such as `localhost:4317` → hostname check (guards against DNS rebinding). */
export function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return true;
  try {
    return LOCAL_HOSTS.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

export const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
