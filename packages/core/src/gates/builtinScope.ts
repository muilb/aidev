/**
 * `builtin/scope` (B-041, H4): every changed file must match one of `with.allow_write` (globs).
 * Each file outside the allowed paths is a `major` finding. This is the reliable write guard;
 * the early check at the agent level (G0) is only a hint.
 */
import { z } from 'zod';
import { defineBuiltin, changedPaths } from './builtinCore.js';
import { matchesAny } from './glob.js';

export const scopeGate = defineBuiltin(
  'scope',
  1,
  z.strictObject({ allow_write: z.array(z.string().trim().min(1)) }),
  (w, ctx) => {
    const files = changedPaths(ctx);
    const outside = files.filter((f) => !matchesAny(w.allow_write, f));
    const shown = w.allow_write.length > 0 ? w.allow_write.join(', ') : '(nothing)';
    return {
      status: outside.length === 0 ? 'pass' : 'fail',
      summary: outside.length === 0 ? `${files.length} changed file(s), all within allow_write` : `${outside.length} of ${files.length} changed file(s) outside allow_write`,
      findings: outside.map((file) => ({
        file,
        line: 0,
        severity: 'major' as const,
        message: `${file} is outside the paths this step may write (allow_write: ${shown}). Revert the change to this file.`,
      })),
    };
  },
);
