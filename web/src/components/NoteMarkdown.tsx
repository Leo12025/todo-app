import { Fragment, type ReactNode } from 'react';

/** 轻量 Markdown 内联解析：全部以 React 文本节点输出，天然防 XSS；链接协议做白名单 */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    const token = m[0];
    if (token.startsWith('**')) out.push(<strong key={i}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('*')) out.push(<em key={i}>{token.slice(1, -1)}</em>);
    else if (token.startsWith('`')) out.push(<code key={i}>{token.slice(1, -1)}</code>);
    else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link) {
        const url = link[2].trim();
        if (/^(https?:\/\/|\/)/i.test(url)) out.push(<a key={i} href={url} target="_blank" rel="noopener noreferrer">{link[1]}</a>);
        else out.push(link[1]);
      }
    }
    last = i + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function NoteMarkdown({ content }: { content: string }) {
  const lines = (content || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]);
      i++;
      blocks.push(<pre key={key++}><code>{buf.join('\n')}</code></pre>);
      continue;
    }
    if (/^#{1,3}\s/.test(line)) {
      const level = line.match(/^#+/)![0].length;
      const text = line.replace(/^#+\s/, '');
      blocks.push(level === 1 ? <h3 key={key++}>{inline(text)}</h3>
        : level === 2 ? <h4 key={key++}>{inline(text)}</h4> : <h5 key={key++}>{inline(text)}</h5>);
      i++; continue;
    }
    if (/^([-*]\s|\d+\.\s)/.test(line)) {
      const ordered = /^\d+\.\s/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^([-*]\s|\d+\.\s)/.test(lines[i])) {
        items.push(lines[i].replace(/^([-*]|\d+\.)\s/, '')); i++;
      }
      blocks.push(ordered
        ? <ol key={key++}>{items.map((t, n) => <li key={n}>{inline(t)}</li>)}</ol>
        : <ul key={key++}>{items.map((t, n) => <li key={n}>{inline(t)}</li>)}</ul>);
      continue;
    }
    if (line.startsWith('> ')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].startsWith('> ')) buf.push(lines[i++].slice(2));
      blocks.push(<blockquote key={key++}>{buf.map((t, n) => <Fragment key={n}>{inline(t)}<br /></Fragment>)}</blockquote>);
      continue;
    }
    if (/^---+$/.test(line.trim())) { blocks.push(<hr key={key++} />); i++; continue; }
    if (!line.trim()) { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,3}\s|```|>\s|([-*]\s|\d+\.\s)|---+$)/.test(lines[i])) {
      para.push(lines[i++]);
    }
    blocks.push(<p key={key++}>{para.map((t, n) => <Fragment key={n}>{n > 0 && <br />}{inline(t)}</Fragment>)}</p>);
  }
  return <div className="note-markdown">{blocks.length ? blocks : <p className="muted">（空白笔记）</p>}</div>;
}
