import { FallbackDecider } from './fallbackDecider.js';
import { JevDecider, type FetchLike } from './jevDecider.js';
import type { Decider } from './types.js';

/** JevDecider when TYPESAFE_API_KEY is set (URL via TYPESAFE_API_URL), else FallbackDecider. */
export function createDecider(env: NodeJS.ProcessEnv = process.env, opts: { fetch?: FetchLike; random?: () => number } = {}): Decider {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) return new FallbackDecider();
  const url = env.TYPESAFE_API_URL?.trim() || undefined;
  return new JevDecider({ apiKey, url, fetch: opts.fetch, random: opts.random });
}
