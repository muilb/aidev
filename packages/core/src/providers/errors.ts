/**
 * Shared error classification for real agent providers.
 *
 * The AgentEvent union is fixed (SPEC §3), so the kind of failure travels as a
 * recognisable prefix of `error.message` (D-55):
 *   - `quota: …`   rate limit / usage limit / billing exhausted
 *   - `auth: …`    not logged in / invalid credentials
 *   - anything else is passed through unchanged.
 */

export type AgentErrorKind = 'quota' | 'auth' | 'other';

export const QUOTA_PREFIX = 'quota:';
export const AUTH_PREFIX = 'auth:';

const QUOTA_RE =
  /\b(rate[ _-]?limit(ed)?|quota|usage limit|limit (reached|exceeded)|insufficient_quota|too many requests|credit balance|out of credits|billing|429)\b/i;
const AUTH_RE =
  /\b(not logged in|log ?in required|please (run )?(\/)?login|unauthori[sz]ed|authentication(_failed| failed| error)?|invalid api key|invalid x-api-key|401|oauth token|not authenticated)\b/i;

/** Classify a free-text error message. An explicit `hint` wins over the text. */
export function classifyAgentError(message: string, hint?: AgentErrorKind): AgentErrorKind {
  if (hint && hint !== 'other') return hint;
  if (QUOTA_RE.test(message)) return 'quota';
  if (AUTH_RE.test(message)) return 'auth';
  return 'other';
}

/** Prefix `message` with `quota:` / `auth:` when it looks like one (idempotent). */
export function formatAgentError(message: string, hint?: AgentErrorKind): string {
  const text = message.trim() || 'unknown agent error';
  if (text.startsWith(QUOTA_PREFIX) || text.startsWith(AUTH_PREFIX)) return text;
  const kind = classifyAgentError(text, hint);
  if (kind === 'quota') return `${QUOTA_PREFIX} ${text}`;
  if (kind === 'auth') return `${AUTH_PREFIX} ${text}`;
  return text;
}

export function isQuotaError(message: string): boolean {
  return message.startsWith(QUOTA_PREFIX);
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Keep the last `max` characters of collected stderr, for error messages. */
export class OutputTail {
  private text = '';
  constructor(private readonly max = 2000) {}
  push(chunk: string): void {
    this.text = (this.text + chunk).slice(-this.max);
  }
  get value(): string {
    return this.text.trim();
  }
}
