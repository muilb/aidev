import { FallbackDecider } from './fallbackDecider.js';
import { JevDecider, type FetchLike } from './jevDecider.js';
import type { Decider } from './types.js';

/** https is required, except for loopback hosts (local mocks). */
export function isAllowedJevUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/**
 * JevDecider only when BOTH TYPESAFE_API_KEY and TYPESAFE_API_URL are set and the URL is allowed;
 * otherwise FallbackDecider. The key is never sent to a guessed host (D-12).
 */
export function createDecider(env: NodeJS.ProcessEnv = process.env, opts: { fetch?: FetchLike; random?: () => number } = {}): Decider {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  const url = env.TYPESAFE_API_URL?.trim();
  if (!apiKey || !url || !isAllowedJevUrl(url)) return new FallbackDecider();
  return new JevDecider({ apiKey, url, fetch: opts.fetch, random: opts.random });
}
