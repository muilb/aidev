import { Fragment, type ReactNode } from 'react';
import { answerParts } from './lib/ask';
import { markdownBlocks, type MdBlock } from './lib/markdown';

/* B-107: an agent's plan laid out as the Markdown it is written in (headings, lists, tables, code). Parsing: lib/markdown.ts. */

/** Text with its inline marks: `**bold**`, `` `code` `` and code inside bold (`answerParts`). */
export function inline(text: string): ReactNode {
  return answerParts(text).map((part, i) => {
    if (part.style === 'bold') return <strong key={i}>{part.text}</strong>;
    if (part.style !== 'code') return <Fragment key={i}>{part.text}</Fragment>;
    const code = <code key={i}>{part.text}</code>;
    return part.bold ? <strong key={i}>{code}</strong> : code;
  });
}

function block(b: MdBlock, key: number): ReactNode {
  switch (b.type) {
    case 'heading': {
      // Inside a card the page already has its h1/h2: plan headings start one level below the card title.
      const level = Math.min(6, b.level + 2);
      const Tag = `h${level}` as 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Tag key={key} className={`md-h md-h${b.level}`}>
          {inline(b.text)}
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p key={key} className="md-p">
          {inline(b.text)}
        </p>
      );
    case 'quote':
      return (
        <blockquote key={key} className="md-quote">
          {inline(b.text)}
        </blockquote>
      );
    case 'rule':
      return <hr key={key} className="md-rule" />;
    case 'code':
      return (
        <pre key={key} className="md-code">
          <code>{b.text}</code>
        </pre>
      );
    case 'list':
      // One flat list with the markers as written: a plan mixes numbered steps and bullets under them.
      return (
        <ul key={key} className="md-list">
          {b.items.map((it, i) => (
            <li key={i} style={it.depth > 0 ? { marginLeft: `${it.depth * 1.4}em` } : undefined}>
              <span className="md-marker" aria-hidden={it.checked !== undefined ? true : undefined}>
                {it.checked !== undefined ? (it.checked ? '☑' : '☐') : it.marker ? `${it.marker}.` : '•'}
              </span>
              <span>
                {it.checked !== undefined && <span className="sr-only">{it.checked ? 'done: ' : 'to do: '}</span>}
                {inline(it.text)}
              </span>
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {b.header.map((c, i) => (
                  <th key={i} scope="col">
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i}>
                  {b.header.map((_, j) => (
                    <td key={j}>{inline(r[j] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** Markdown text as formatted blocks. `className` adds to `md` (e.g. the size limits of the place it is shown in). */
export function Markdown({ text, className, testid }: { text: string; className?: string; testid?: string }) {
  return (
    <div className={`md${className ? ` ${className}` : ''}`} data-testid={testid}>
      {markdownBlocks(text).map(block)}
    </div>
  );
}
