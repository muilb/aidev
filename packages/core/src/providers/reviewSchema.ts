/**
 * SPEC §4 review JSON as a JSON Schema for structured output. Every property is required and
 * `additionalProperties` is false, as OpenAI and Anthropic strict structured output require.
 */
export const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'file', 'line', 'severity', 'message'],
        properties: {
          id: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          message: { type: 'string' },
        },
      },
    },
  },
} as const;
