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

const conditionalEmailMarkup = /<!--\s*\[if\b[^\]\r\n]{1,60}\]\s*>\s*(?:<!-->|-->)?|(?:<!--\s*)?<!\s*\[endif\]\s*-->/i;
const newsletterImport = /@import\s+(?:url\([^;\r\n]*\)|"[^"\r\n]*"|'[^'\r\n]*');/i;
const newsletterRule = /^\s*(?:@media\b[^{}]*|[\w.#,: >+~*\[\]="'-]+)\{(?:[^{}]|\{[^{}]*\})*\}/;

function stripNewsletterStyle(value) {
  const start = value.slice(0, 6000);
  const imported = newsletterImport.exec(start);
  if (!imported) return value;
  const intro = start.slice(0, imported.index);
  if (intro.includes('`')) return value;
  const stylesStart = imported.index + imported[0].length;
  let end = stylesStart;
  const tail = start.slice(stylesStart);
  if (!/\b(?:border-collapse|mso-table-lspace|responsive-column)\b/i.test(tail)) return value;
  for (let rule; (rule = newsletterRule.exec(start.slice(end)));) end += rule[0].length;
  return end > stylesStart ? intro + value.slice(end) : value;
}

export function needsPlainProjection(value = '') {
  if (!value.trim() || conditionalEmailMarkup.test(value)) return true;
  if (stripNewsletterStyle(value) !== value) return true;
  // Flattened HTML alternatives sometimes put all the extracted links on one line.
  const bareReference = /\[(?:https?:\/\/|www\.)[^\]\s<>]+\](?!\()/gi;
  let longReferences = 0;
  for (const line of value.split(/\r\n?|\n/)) {
    const references = line.match(bareReference) ?? [];
    if (references.length >= 4) return true;
    if (references.some(reference => reference.length > 68) && ++longReferences >= 4) return true;
  }
  return false;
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

function compactLinkText(text, href) {
  const limit = 56;
  const shown = text.trim();
  if (shown.length <= limit || webAddress(shown) !== href) return text;

  const { host, pathname, search, hash } = new URL(href);
  const path = pathname === '/' ? '' : pathname;
  const pathBudget = Math.max(0, limit - host.length - 1);
  const preview = path.slice(0, pathBudget).replace(/%[\da-f]?$/i, '');
  const omitted = preview !== path || search || hash;
  return host + preview + (omitted ? '…' : '');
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
        tokens.push({ kind: 'link', text: compactLinkText(label || shown, href), href });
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
  const cleaned = stripNewsletterStyle(value).replace(new RegExp(conditionalEmailMarkup.source, 'gi'), '');
  const readable = needsPlainProjection(value) ? cleaned
    .replace(/^\s*\[\.\][ \t]*$/gm, '')
    .replace(/^([ \t]*)\[([^\[\]\r\n]+)\][ \t]*\r?\n[ \t]*\[(https?:\/\/[^\]\s<>]+)\][ \t]*$/gm, '$1[$2]($3)')
    : cleaned;
  const lines = readable
    .replace(/\r\n?/g, '\n').split('\n');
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

const readableTags = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'i', 'li', 'ol', 'p', 'pre', 's', 'strong', 'sub', 'sup', 'u', 'ul',
]);
const layoutBlocks = new Set(['center', 'table', 'tr', 'dd', 'dt']);
const tableTags = new Set(['caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td']);
const linkBlocks = 'div, p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th';

function isNumericLabel(text) {
  const value = text.trim().replace(/(?:Kč|CZK|EUR|USD|kg|g|ks|pcs|ml|l|cm|mm|m)(?!\p{L})/giu, '');
  return /\d/u.test(value) && /^[\d\s\p{Sc}.,%×/+−–-]+$/u.test(value);
}

function simplifyProjectedLinks(fragment, document) {
  const links = Array.from(fragment.querySelectorAll('a[href]'));
  const targets = links.map(link => link.getAttribute('href'));
  for (const [index, link] of links.entries()) {
    const href = targets[index];
    if (isNumericLabel(link.textContent) && [targets[index - 1], targets[index + 1]].includes(href)) {
      link.replaceWith(...link.childNodes);
      continue;
    }

    // A linked product card can wrap the title, size and both prices in a single anchor.
    const blocks = Array.from(link.querySelectorAll(linkBlocks)).filter(block =>
      block.textContent.trim() && !block.querySelector(linkBlocks));
    if (blocks.length < 2) continue;
    const label = blocks.find(block => !isNumericLabel(block.textContent)) ?? blocks[0];
    const card = document.createElement('div');
    card.className = 'letter-text-link-card';
    card.append(...link.childNodes);
    link.replaceWith(card);
    link.append(...label.childNodes);
    label.append(link);
  }
}

export function visibleEmailText(source, document) {
  const view = source.ownerDocument.defaultView;
  const fragment = document.createDocumentFragment();
  function append(node, destination, inDataTable = false) {
    if (node.nodeType === 3) {
      destination.append(document.createTextNode(stripNewsletterStyle(node.textContent)));
      return;
    }
    if (node.nodeType !== 1 || node.hidden) return;
    const tag = node.localName;
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return;
    if (tag === 'img') {
      if (node.alt) destination.append(document.createTextNode(node.alt));
      return;
    }
    if (tag === 'table') {
      inDataTable = !['presentation', 'none'].includes(node.getAttribute('role'))
        && Boolean(node.querySelector(':scope > caption, :scope > :is(thead, tbody, tfoot) > tr > th'));
    }
    const dataTableTag = inDataTable && (tag === 'table' || tableTags.has(tag));
    const readableTag = dataTableTag || readableTags.has(tag)
      ? tag : layoutBlocks.has(tag) || (tag === 'span' && style.display === 'block') ? 'div'
        : tag === 'span' && style.textDecorationLine === 'line-through' ? 's' : null;
    const element = readableTag ? document.createElement(readableTag) : destination;
    if (tag === 'tr' && !inDataTable) element.className = 'letter-text-row';
    if (inDataTable && (tag === 'td' || tag === 'th')) {
      if (node.colSpan > 1) element.colSpan = Math.min(node.colSpan, 20);
      if (node.rowSpan > 1) element.rowSpan = Math.min(node.rowSpan, 50);
      if (tag === 'th') element.scope = node.scope;
    }
    for (const child of node.childNodes) append(child, element, inDataTable);
    if (readableTag === 'a' && node.getAttribute('role') === 'link') {
      const href = webAddress(node.title);
      if (href) {
        element.setAttribute('href', href);
        const label = compactLinkText(element.textContent, href);
        if (label !== element.textContent) element.textContent = label;
      }
    }
    if (readableTag === 'table') {
      const wrapper = document.createElement('div');
      wrapper.className = 'letter-text-table';
      wrapper.append(element);
      destination.append(wrapper);
    } else if (readableTag) destination.append(element);
    if (!inDataTable && (tag === 'td' || tag === 'th')) {
      destination.append(document.createTextNode(' '));
    }
  }
  for (const child of source.childNodes) append(child, fragment);
  simplifyProjectedLinks(fragment, document);
  return fragment;
}
