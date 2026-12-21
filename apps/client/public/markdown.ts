const fence = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const fenceEnd = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/;
const underline = /^ {0,3}(=+|-+)[ \t]*$/;
const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const quote = /^ {0,3}>[ \t]?/;
const listItem = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/;
const escape = /\\([!-/:-@[-`{-~])/g;
const punctuation = /[\p{P}\p{S}]/u;

export type MarkdownImage = (path: string, alt: string, title?: string) => HTMLElement | undefined;

export function renderMarkdown(target: HTMLElement, source: string, image?: MarkdownImage) {
  const fragment = target.ownerDocument.createDocumentFragment();
  appendBlocks(fragment, source.replace(/\r\n?/g, '\n').split('\n'), image);
  target.replaceChildren(fragment);
}

function element<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement | DocumentFragment, tag: K) {
  const child = parent.ownerDocument.createElement(tag);
  parent.append(child);
  return child;
}

function codeEnds(source: string) {
  const ends = new Map<number, number>();
  const previous = new Map<number, number>();
  for (const match of source.matchAll(/`+/g)) {
    const size = match[0].length;
    const start = previous.get(size);
    if (start !== undefined) ends.set(start, match.index!);
    previous.set(size, match.index!);
  }
  return ends;
}

function appendInline(parent: HTMLElement | DocumentFragment, source: string, image?: MarkdownImage, table = false) {
  const tokens = /\\[!-/:-@[-`{-~]|`+|!?\[|\*+|_+|\\?\n/g;
  const label = /(!?)\[((?:\\[^\n]|[^[\]\\\n])*)\]\(/y;
  const destination = /(?:<([^<>\s]+)>|((?:[^()\s[\]\\<>]|\\[^\s]|\([^()\s[\]<>]*\))+))(?:[ \t]+"([^"\n]*)")?[ \t]*\)/y;
  const ends = codeEnds(source);
  const markers: Text[] = [];
  let start = 0;
  for (let match; (match = tokens.exec(source));) {
    const token = match[0];
    const before = source.slice(start, match.index);
    if (before) parent.append(token.endsWith('\n') ? before.trimEnd() : before);
    if (token.endsWith('\n')) {
      element(parent, 'br');
    } else if (token[0] === '\\') {
      parent.append(token[1]);
    } else if (token[0] === '`') {
      const end = ends.get(match.index);
      if (end === undefined) {
        parent.append(token);
      } else {
        let code = source.slice(tokens.lastIndex, end).replaceAll('\n', ' ');
        if (table) code = code.replaceAll('\\|', '|');
        if (code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1);
        element(parent, 'code').textContent = code;
        tokens.lastIndex = end + token.length;
      }
    } else if (token.endsWith('[')) {
      label.lastIndex = match.index;
      const text = label.exec(source);
      destination.lastIndex = label.lastIndex;
      const url = text && destination.exec(source);
      if (text && url) {
        const href = (url[1] ?? url[2]).replace(escape, '$1');
        const title = url[3]?.replace(escape, '$1');
        const thumbnail = text[1] ? image?.(href, text[2].replace(escape, '$1'), title) : undefined;
        if (thumbnail) {
          parent.append(thumbnail);
        } else if (!text[1] && /^https?:\/\//i.test(href) && URL.canParse(href)) {
          const link = element(parent, 'a');
          link.href = href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          if (title) link.title = title;
          appendInline(link, text[2], undefined, table);
        } else {
          parent.append(source.slice(match.index, destination.lastIndex));
        }
        tokens.lastIndex = destination.lastIndex;
      } else {
        parent.append(token);
      }
    } else {
      const left = source[match.index - 1] ?? ' ';
      const right = source[tokens.lastIndex] ?? ' ';
      const leftSpace = /\s/.test(left);
      const rightSpace = /\s/.test(right);
      const leftPunctuation = punctuation.test(left);
      const rightPunctuation = punctuation.test(right);
      const opens = !rightSpace && (!rightPunctuation || leftSpace || leftPunctuation);
      const closes = !leftSpace && (!leftPunctuation || rightSpace || rightPunctuation);
      const symbol = token[0];
      let remaining = token.length;
      if (remaining <= 3 && closes && (symbol === '*' || !opens || rightPunctuation)) {
        while (remaining && markers.at(-1)?.data[0] === symbol) {
          const marker = markers.at(-1)!;
          const width = Math.min(2, remaining, marker.length);
          const emphasis = parent.ownerDocument.createElement(width === 2 ? 'strong' : 'em');
          while (marker.nextSibling) emphasis.append(marker.nextSibling);
          parent.append(emphasis);
          marker.deleteData(0, width);
          if (!marker.length) markers.pop()!.remove();
          remaining -= width;
        }
      }
      if (remaining) {
        const marker = parent.ownerDocument.createTextNode(symbol.repeat(remaining));
        parent.append(marker);
        if (remaining <= 3 && opens && (symbol === '*' || !closes || leftPunctuation)) markers.push(marker);
      }
    }
    start = tokens.lastIndex;
  }
  if (start < source.length) parent.append(source.slice(start));
}

function tableCells(line: string) {
  const cells: string[] = [];
  const tokens = /\\[\\|`]|`+|\|/g;
  const ends = codeEnds(line);
  let start = 0;
  for (let match; (match = tokens.exec(line));) {
    if (match[0] === '|') {
      cells.push(line.slice(start, match.index).trim());
      start = tokens.lastIndex;
    } else if (match[0][0] === '`') {
      const end = ends.get(match.index);
      if (end !== undefined) tokens.lastIndex = end + match[0].length;
    }
  }
  if (!cells.length) return null;
  cells.push(line.slice(start).trim());
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells;
}

function startsBlock(line: string) {
  return fence.test(line) || heading.test(line) || rule.test(line) || quote.test(line) || listItem.test(line);
}

function appendBlocks(parent: HTMLElement | DocumentFragment, lines: string[], image: MarkdownImage | undefined, depth = 0, tight = false) {
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (!line.trim()) continue;
    const opening = fence.exec(line);
    const title = heading.exec(line);
    const item = listItem.exec(line);
    if (opening) {
      const marker = opening[1] ?? opening[2];
      const body: string[] = [];
      while (i < lines.length) {
        const closing = fenceEnd.exec(lines[i]);
        if (closing && closing[1][0] === marker[0] && closing[1].length >= marker.length) break;
        body.push(lines[i++]);
      }
      element(element(parent, 'pre'), 'code').textContent = body.join('\n') + (i < lines.length && body.length ? '\n' : '');
      i++;
    } else if (title) {
      const tag = `h${title[1].length}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      appendInline(element(parent, tag), (title[2] ?? '').trim().replace(/(?:^|[ \t])#+$/, '').trimEnd(), image);
    } else if (rule.test(line)) {
      element(parent, 'hr');
    } else if (depth < 24 && quote.test(line)) {
      const body = [line.replace(quote, '')];
      while (i < lines.length && quote.test(lines[i])) body.push(lines[i++].replace(quote, ''));
      appendBlocks(element(parent, 'blockquote'), body, image, depth + 1);
    } else if (depth < 24 && item) {
      const marker = item[2].at(-1)!;
      const ordered = marker === '.' || marker === ')';
      const list = element(parent, ordered ? 'ol' : 'ul');
      if (ordered && Number.parseInt(item[2], 10) !== 1) list.setAttribute('start', item[2].slice(0, -1));
      const items: string[][] = [];
      let loose = false;
      let next = item;
      while (true) {
        const indent = ' '.repeat(next[1].length + next[2].length + (next[3]?.length ?? 1));
        const body = [next[4] ?? ''];
        let blank = false;
        while (i < lines.length) {
          if (!lines[i].trim()) {
            blank = true;
          } else if (lines[i].startsWith(indent)) {
            if (blank) body.push('');
            body.push(lines[i].slice(indent.length));
            loose ||= blank;
            blank = false;
          } else break;
          i++;
        }
        items.push(body);
        const sibling = i < lines.length && !rule.test(lines[i]) ? listItem.exec(lines[i]) : null;
        if (!sibling?.[2].endsWith(marker)) break;
        next = sibling;
        loose ||= blank;
        i++;
      }
      for (const body of items) appendBlocks(element(list, 'li'), body, image, depth + 1, !loose);
    } else {
      const separator = lines[i] ?? '';
      if (/^ {0,3}[:|-]/.test(separator)) {
        const header = tableCells(line);
        const divider = tableCells(separator);
        const labels = header ?? [line.trim()];
        const rules = divider ?? [separator.trim()];
        if ((header || divider) && labels.length && labels.length === rules.length && rules.every(cell => /^:?-+:?$/.test(cell))) {
          const scroll = element(parent, 'div');
          scroll.className = 'table-scroll';
          const table = element(scroll, 'table');
          const row = (section: HTMLElement, tag: 'th' | 'td', cells: string[]) => {
            const tr = element(section, 'tr');
            for (let col = 0; col < labels.length; col++) {
              const cell = element(tr, tag);
              if (tag === 'th') cell.setAttribute('scope', 'col');
              const left = rules[col].startsWith(':');
              const right = rules[col].endsWith(':');
              if (left || right) cell.style.textAlign = left ? (right ? 'center' : 'left') : 'right';
              appendInline(cell, cells[col] ?? '', image, true);
            }
          };
          row(element(table, 'thead'), 'th', labels);
          const body = element(table, 'tbody');
          i++;
          while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) {
            const value = lines[i++];
            row(body, 'td', tableCells(value) ?? [value.trim()]);
          }
          continue;
        }
      }
      const body = [line.trimStart()];
      while (i < lines.length && lines[i].trim() && !underline.test(lines[i]) && !startsBlock(lines[i])) {
        body.push(lines[i++].trimStart());
      }
      const setext = underline.exec(lines[i] ?? '');
      if (setext) {
        appendInline(element(parent, setext[1][0] === '=' ? 'h1' : 'h2'), body.join('\n').trimEnd(), image);
        i++;
      } else {
        appendInline(tight ? parent : element(parent, 'p'), body.join('\n').trimEnd(), image);
      }
    }
  }
}
