/**
 * ASSUMED TypeSafe "Jev" wire schema (D-12). The real API docs could not be
 * reached, so everything that depends on the request/response shape lives in
 * this one file. Adjust `buildJevRequest` / `parseJevResponse` when the real
 * schema is known; nothing else needs to change.
 *
 * Assumed contract:
 *   POST $TYPESAFE_API_URL   (Authorization: Bearer <key>)
 *   choice: { "type": "choice", "question": str, "options": [{ "id": str, "text": str }] }
 *   yes/no: { "type": "yes_no", "question": str }
 *   reply:  { "answer": str, "confidence": number 0..1 }   (choice: option id; yes/no: "yes" | "no")
 */
export const DEFAULT_JEV_URL = 'https://api.typesafe.ai/v1/jev/decide';

export type JevQuestion =
  | { kind: 'choice'; question: string; options: Array<{ id: string; text: string }> }
  | { kind: 'yes_no'; question: string };

export interface JevAnswer {
  answer: string;
  confidence: number;
}

export function buildJevRequest(q: JevQuestion): unknown {
  return q.kind === 'choice'
    ? { type: 'choice', question: q.question, options: q.options }
    : { type: 'yes_no', question: q.question };
}

/** Returns undefined when the payload does not match the assumed schema. */
export function parseJevResponse(json: unknown): JevAnswer | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const { answer, confidence } = json as Record<string, unknown>;
  if (typeof answer !== 'string' || typeof confidence !== 'number' || !Number.isFinite(confidence)) return undefined;
  return { answer, confidence };
}
