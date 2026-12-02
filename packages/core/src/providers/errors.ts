/**
 * Shared error classification for real agent providers.
 *
 * The AgentEvent union is fixed (SPEC §3), so the kind of failure travels as a
 * recognisable prefix of `error.message` (D-55):
 *   - `quota: …`   rate limit / usage limit / billing exhausted
 *   - `auth: …`    not logged in / invalid credentials
 *   - `model: …`   the model does not exist / the account has no access to it
 *   - anything else is passed through unchanged.
 * Anything that looks like a secret is redacted from error messages (D-67).
 */

export type AgentErrorKind = 'quota' | 'auth' | 'model' | 'other';

export const QUOTA_PREFIX = 'quota:';
export const AUTH_PREFIX = 'auth:';
export const MODEL_PREFIX = 'model:';

// Status codes only count next to an HTTP-ish word, never as a bare number inside other text.
const QUOTA_RE =
  /\brate[ _-]?limit|\bquota\b|\busage limit|\bhit your (?:usage )?limit|\blimit (?:reached|exceeded)\b|\binsufficient_quota\b|\btoo many requests\b|\bcredit balance\b|\bout of credits\b|\bbilling[ _]error\b|\b(?:status|http|error|code)[ :=]{1,3}429\b|\b429 too many\b/i;
const AUTH_RE =
  /\bnot logged in\b|\blog ?in required\b|\bplease (?:run )?\/?login\b|\bunauthori[sz]ed\b|\bauthentication(?:_failed| failed| error)\b|\binvalid (?:x-)?api[ -]?key\b|\b(?:status|http|error|code)[ :=]{1,3}401\b|\b401 unauthori[sz]ed\b|\bnot authenticated\b|\boauth token (?:has )?expired\b/i;

// Deliberately not anchored: the text may carry a vendor prefix (`codex: Project … does not have access to model …`).
// `[^.\n]` keeps "model" and the verb in the same sentence ("model.ts does not exist" must not match).
const MODEL_RE =
  /\bdoes not have access to (?:the )?model\b|\bmodel_not_found\b|\bmodel\b[^.\n]{0,80}\bdoes not exist\b|\bnot supported\b[^.\n]{0,60}\bmodel\b|\binvalid model\b/i;

/** The model name quoted in a model error (`model \`gpt-5.4\``), if any. */
export function extractModelName(message: string): string | undefined {
  return /\bmodel\s+`([^`\n]+)`/i.exec(message)?.[1] ?? /`([^`\n]+)`\s+model\b/i.exec(message)?.[1];
}

/** Classify a free-text error message. An explicit `hint` wins over the text. */
export function classifyAgentError(message: string, hint?: AgentErrorKind): AgentErrorKind {
  if (hint && hint !== 'other') return hint;
  if (QUOTA_RE.test(message)) return 'quota';
  if (AUTH_RE.test(message)) return 'auth';
  // Last, so existing quota/auth classification never changes.
  if (MODEL_RE.test(message)) return 'model';
  return 'other';
}

/** High-confidence token shapes, with a label for reports (the matched text is never reported). */
export const SECRET_TOKEN_PATTERNS: { label: string; re: RegExp }[] = [
  { label: 'API key (sk-…)', re: /\bsk-[A-Za-z0-9_-]{12,}/g }, // OpenAI / Anthropic style keys (sk-ant-…, sk-proj-…)
  { label: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { label: 'GitHub token', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { label: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { label: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g },
  { label: 'Bearer/Basic credential', re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi },
];

/** `api_key = "…"`, `password: …`: group 1 is the key part, the value follows. Loose, so callers may want to check the value's entropy. */
export const SECRET_ASSIGNMENT_PATTERN = /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi;

const SECRET_PATTERNS: RegExp[] = [...SECRET_TOKEN_PATTERNS.map((p) => p.re), SECRET_ASSIGNMENT_PATTERN];

/** Replace anything that looks like a key or token with `[REDACTED]`. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, p1: unknown) => (typeof p1 === 'string' && !/^(?:Bearer|Basic)$/i.test(p1) ? `${p1}[REDACTED]` : typeof p1 === 'string' ? `${p1} [REDACTED]` : '[REDACTED]'));
  }
  return out;
}

/** Redact, then prefix `quota:` / `auth:` / `model:` when it looks like one (idempotent). */
export function formatAgentError(message: string, hint?: AgentErrorKind): string {
  const text = redactSecrets(message.trim()) || 'unknown agent error';
  if (text.startsWith(QUOTA_PREFIX) || text.startsWith(AUTH_PREFIX) || text.startsWith(MODEL_PREFIX)) return text;
  const kind = classifyAgentError(text, hint);
  if (kind === 'quota') return `${QUOTA_PREFIX} ${text}`;
  if (kind === 'auth') return `${AUTH_PREFIX} ${text}`;
  if (kind === 'model') return `${MODEL_PREFIX} ${text}`;
  return text;
}

export function isQuotaError(message: string): boolean {
  return message.startsWith(QUOTA_PREFIX);
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Keep the last `max` characters of collected stderr, for error messages (secrets redacted). */
export class OutputTail {
  private text = '';
  constructor(private readonly max = 2000) {}
  push(chunk: string): void {
    this.text = (this.text + chunk).slice(-this.max);
  }
  get value(): string {
    return redactSecrets(this.text.trim());
  }
}
