import { describe, expect, it } from 'vitest';
import { markdownBlocks } from './markdown';

/** B-107: the plan's Markdown as blocks. */
describe('markdownBlocks', () => {
  it('headings, paragraphs (line breaks kept), rules', () => {
    expect(markdownBlocks('# Plan\n\nFirst line\nsecond line\n\n---\n## Steps ##\n### C#')).toEqual([
      { type: 'heading', level: 1, text: 'Plan' },
      { type: 'paragraph', text: 'First line\nsecond line' },
      { type: 'rule' },
      { type: 'heading', level: 2, text: 'Steps' },
      { type: 'heading', level: 3, text: 'C#' },
    ]);
  });

  it('a list keeps each marker: numbered steps with bullets under them, continuation lines, task items', () => {
    const [list] = markdownBlocks('1. Add the route\n   - `GET /notes`\n   - tests\n     in `notes.test.ts`\n2. Wire the UI\n- [x] done\n- [ ] open');
    expect(list).toEqual({
      type: 'list',
      items: [
        { text: 'Add the route', depth: 0, marker: '1' },
        { text: '`GET /notes`', depth: 1 },
        { text: 'tests\nin `notes.test.ts`', depth: 1 },
        { text: 'Wire the UI', depth: 0, marker: '2' },
        { text: 'done', depth: 0, checked: true },
        { text: 'open', depth: 0, checked: false },
      ],
    });
  });

  it('a list ends at a blank line or at text that is not indented', () => {
    expect(markdownBlocks('- a\n- b\nafter\n\n* c').map((b) => b.type)).toEqual(['list', 'paragraph', 'list']);
  });

  it('a table: header, separator, rows; a row of pipes without a separator stays text', () => {
    expect(markdownBlocks('| File | Change |\n|---|:--|\n| `a.ts` | add |\n| b.ts | |')).toEqual([
      { type: 'table', header: ['File', 'Change'], rows: [['`a.ts`', 'add'], ['b.ts', '']] },
    ]);
    expect(markdownBlocks('| not | a table |')).toEqual([{ type: 'paragraph', text: '| not | a table |' }]);
  });

  it('fenced code is kept as written (no headings or lists inside); an unclosed fence stays text', () => {
    expect(markdownBlocks('```ts\n# not a heading\n- not a list\n```\nafter')).toEqual([
      { type: 'code', text: '# not a heading\n- not a list', lang: 'ts' },
      { type: 'paragraph', text: 'after' },
    ]);
    expect(markdownBlocks('```\nnever closed')).toEqual([{ type: 'paragraph', text: '```\nnever closed' }]);
  });

  it('quotes; Windows line ends; nothing is dropped from text it does not recognise', () => {
    expect(markdownBlocks('> note\r\n> more\r\n\r\n#hashtag and 2023. was a year')).toEqual([
      { type: 'quote', text: 'note\nmore' },
      { type: 'paragraph', text: '#hashtag and 2023. was a year' },
    ]);
    expect(markdownBlocks('')).toEqual([]);
    expect(markdownBlocks('(empty plan)')).toEqual([{ type: 'paragraph', text: '(empty plan)' }]);
  });

  it('every non-blank line of a plan ends up in some block', () => {
    const plan = '# Title\nintro\n\n1. one\n2. two\n   - sub\n\n| a | b |\n|--|--|\n| 1 | 2 |\n\n```\ncode\n```\n> q\nlast';
    const text = JSON.stringify(markdownBlocks(plan));
    for (const word of ['Title', 'intro', 'one', 'two', 'sub', '"a"', '"b"', '"1"', '"2"', 'code', '"q"', 'last']) expect(text).toContain(word);
  });
});
