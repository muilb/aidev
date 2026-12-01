import type { Finding } from '../types.js';

/** D-09: lowercase, drop digits, collapse whitespace. */
export function normalizeMessage(message: string): string {
  return message.toLowerCase().replace(/[0-9]+/g, '').replace(/\s+/g, ' ').trim();
}

export function normalizeFile(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function findingKey(f: Pick<Finding, 'file' | 'message'>): string {
  return `${normalizeFile(f.file)}\u0000${normalizeMessage(f.message)}`;
}

/** Order-independent identity of a set of findings (D-09), regardless of source gate/review. */
export function findingSetKey(findings: readonly Pick<Finding, 'file' | 'message'>[]): string {
  return [...new Set(findings.map(findingKey))].sort().join('\u0001');
}

export function sameFindingSet(a: readonly Finding[], b: readonly Finding[]): boolean {
  return findingSetKey(a) === findingSetKey(b);
}
