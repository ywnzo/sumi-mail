export function cleanMailLabel(value) {
  return String(value ?? '')
    .replace(/[0-9#*]\uFE0F?\u20E3/gu, '')
    .normalize('NFKC')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\p{So}\uFE0E\uFE0F]/gu, '')
    .replace(/[\p{Cf}\uFFFD]/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
}

function webAddress(text) {
  try {
    const url = new URL(/^www\./i.test(text) ? 'https://' + text : text);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Invalid text remains part of the message.
  }
  return null;
}

function trimUrl(text) {
  let url = text.replace(/[.,!?;:]+$/u, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    const extra = url.split(close).length - url.split(open).length;
    for (let count = 0; count < extra && url.endsWith(close); count++) url = url.slice(0, -1);
  }
  return url;
}

export function mailInline(value) {
  const pattern = /(?<code>`[^`\n]+`)|\[(?<label>[^\]\n]+)\]\((?<target>https?:\/\/[^\s<>]+|www\.[^\s<>]+)\)|(?<bare>https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+)|\*\*(?<strong>[^*\n]+)\*\*|__(?<strongAlt>[^_\n]+)__|(?<![\p{L}\p{N}*])\*(?<em>[^*\n]+)\*(?!\*)|(?<![\p{L}\p{N}_])_(?<emAlt>[^_\n]+)_(?![\p{L}\p{N}_])/giu;
  const tokens = [];
  let end = 0;
  const text = value => {
    if (!value) return;
    if (tokens.at(-1)?.kind === 'text') tokens.at(-1).text += value;
    else tokens.push({ kind: 'text', text: value });
  };
  for (const match of value.matchAll(pattern)) {
    const { code, label, target, bare, strong, strongAlt, em, emAlt } = match.groups;
    text(value.slice(end, match.index));
    end = match.index + match[0].length;
    if (target || bare) {
      const shown = bare ? trimUrl(bare) : target;
      const href = webAddress(shown);
      if (href && (!bare || !/[\p{L}\p{N}_@]/u.test(value[match.index - 1] || ''))) {
        tokens.push({ kind: 'link', text: label || shown, href });
        if (bare) text(bare.slice(shown.length));
      } else text(match[0]);
    } else if (code) tokens.push({ kind: 'code', text: code.slice(1, -1) });
    else if (strong || strongAlt) tokens.push({ kind: 'strong', text: strong || strongAlt });
    else tokens.push({ kind: 'em', text: em || emAlt });
  }
  text(value.slice(end));
  return tokens;
}

export function mailBlocks(value) {
  const blocks = [];
  let body = [];
  let list;
  const flush = () => {
    if (body.length) blocks.push({ kind: 'paragraph', text: body.join('\n') });
    body = [];
    list = undefined;
  };
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    const setext = line.trim() && /^\s*(===+|---+)\s*$/.exec(lines[index + 1] || '');
    const item = /^\s{0,3}(?:(\d{1,9})[.)]|[-+*])\s+(.+)$/.exec(line);
    if (!line.trim()) flush();
    else if (heading || (setext && !item && !/^\s*>/.test(line))) {
      flush();
      const rank = heading ? heading[1].length : setext[1][0] === '=' ? 1 : 2;
      blocks.push({ kind: 'heading', rank, text: heading ? heading[2] : line.trim() });
      if (!heading) index++;
    } else if (/^\s{0,3}```/.test(line)) {
      flush();
      const fence = [];
      while (++index < lines.length && !/^\s{0,3}```/.test(lines[index])) fence.push(lines[index]);
      blocks.push({ kind: 'pre', text: fence.join('\n') });
    } else if (/^\s{0,3}>/.test(line)) {
      flush();
      const quoted = [line.replace(/^\s{0,3}> ?/, '')];
      while (/^\s{0,3}>/.test(lines[index + 1] || '')) quoted.push(lines[++index].replace(/^\s{0,3}> ?/, ''));
      blocks.push({ kind: 'quote', text: quoted.join('\n') });
    } else if (item) {
      const ordered = Boolean(item[1]);
      if (!list || list.ordered !== ordered) {
        flush();
        list = { kind: 'list', ordered, start: Number(item[1]) || 1, items: [] };
        blocks.push(list);
      }
      list.items.push(item[2]);
    } else {
      list = undefined;
      body.push(line);
    }
  }
  flush();
  return blocks;
}

function appendInline(parent, text, doc, depth = 0) {
  for (const token of mailInline(text)) {
    if (token.kind === 'text') parent.append(doc.createTextNode(token.text));
    else {
      const element = doc.createElement(token.kind === 'link' ? 'a' : token.kind);
      if (token.href) {
        element.href = token.href;
        element.title = token.href;
        element.target = '_blank';
        element.rel = 'noopener noreferrer';
      }
      if (depth < 2 && (token.kind === 'strong' || token.kind === 'em')) appendInline(element, token.text, doc, depth + 1);
      else element.textContent = token.text;
      parent.append(element);
    }
  }
}

export function renderMailText(container, value) {
  const doc = container.ownerDocument;
  const content = doc.createDocumentFragment();
  for (const block of mailBlocks(value)) {
    const tag = {
      heading: 'h' + Math.min(6, block.rank + 2),
      paragraph: 'p',
      list: block.ordered ? 'ol' : 'ul',
      quote: 'blockquote',
      pre: 'pre',
    }[block.kind];
    const element = doc.createElement(tag);
    if (block.kind === 'list') {
      if (block.ordered) element.start = block.start;
      for (const text of block.items) {
        const item = doc.createElement('li');
        appendInline(item, text, doc);
        element.append(item);
      }
    } else if (block.kind === 'pre') element.textContent = block.text;
    else appendInline(element, block.text, doc);
    content.append(element);
  }
  container.replaceChildren(content);
}
