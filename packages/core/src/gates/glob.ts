/**
 * Small glob matcher for gate `with` options (B-041). No dependency: picomatch/minimatch are only
 * transitive packages of the monorepo, so importing them from core would be an undeclared dependency.
 *
 * Syntax (paths are matched in `/` form; `\` in the path is treated as `/`, so it is Windows-safe):
 *  - `*`   any run of characters except `/`
 *  - `?`   one character except `/`
 *  - `**`  any run of characters including `/`; `**` + `/` also matches zero directories
 *          (`docs/**` = everything under docs/; `**` + `/x.ts` = x.ts at any depth, including the root)
 *  - `{a,b}` alternatives (no nesting)
 *  - every other character is literal; matching is case-sensitive; a leading `./` or `/` is ignored.
 */

const cache = new Map<string, RegExp>();

const escapeRe = (s: string): string => s.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');

function normalize(p: string): string {
  return p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}

function translate(pattern: string): string {
  let out = '';
  let i = 0;
  let inBrace = false;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i += 2;
        if (pattern[i] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        i += 1;
        out += '[^/]*';
      }
    } else if (c === '?') {
      i += 1;
      out += '[^/]';
    } else if (c === '{' && !inBrace && pattern.indexOf('}', i) > i) {
      inBrace = true;
      i += 1;
      out += '(?:';
    } else if (c === '}' && inBrace) {
      inBrace = false;
      i += 1;
      out += ')';
    } else if (c === ',' && inBrace) {
      i += 1;
      out += '|';
    } else {
      i += 1;
      out += escapeRe(c);
    }
  }
  return out;
}

/** Compile `pattern` (cached). */
export function globToRegExp(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    re = new RegExp(`^${translate(normalize(pattern))}$`);
    if (cache.size > 500) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

/** Does `path` match the glob `pattern`? */
export function globMatch(pattern: string, path: string): boolean {
  return globToRegExp(pattern).test(normalize(path));
}

/** Does `path` match at least one of `patterns`? */
export function matchesAny(patterns: readonly string[], path: string): boolean {
  const p = normalize(path);
  return patterns.some((g) => globToRegExp(g).test(p));
}
