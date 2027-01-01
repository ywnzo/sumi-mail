// The author stylesheet is parsed off-document. Only email layout and typography declarations
// are copied into the frame, so CSS cannot fetch assets or position overlays over the reader.
const allowed = [
  'background-color', 'color', 'font-family', 'font-size', 'font-style', 'font-weight',
  'line-height', 'letter-spacing', 'text-align', 'text-decoration-line',
  'text-decoration-color', 'text-transform', 'vertical-align', 'white-space',
  'overflow-wrap', 'word-break', 'direction', 'display', 'visibility', 'float', 'clear',
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
  'border-radius', 'border-collapse', 'border-spacing', 'table-layout', 'list-style-type',
  ...['top', 'right', 'bottom', 'left'].flatMap(side => [
    `padding-${side}`, `margin-${side}`, `border-${side}-width`,
    `border-${side}-style`, `border-${side}-color`,
  ]),
];

const containerTags = new Set(['TABLE', 'DIV', 'CENTER', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER']);
const widthLimits = { '': 320, px: 320, em: 20, rem: 20, ch: 30, pt: 240, cm: 8, mm: 80, in: 3.3 };

function isWideConstraint(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(px|em|rem|ch|pt|cm|mm|in)?\s*$/i.exec(String(value ?? ''));
  if (!match) return false;
  const limit = widthLimits[(match[2] || '').toLowerCase()];
  return limit !== undefined && Number(match[1]) >= limit;
}

function isContainerElement(node) {
  if (!node?.tagName) return false;
  if (containerTags.has(node.tagName)) return true;
  if (node.tagName === 'TD' || node.tagName === 'TH') {
    const siblings = Array.from(node.parentElement?.children ?? [])
      .filter(child => child.tagName === 'TD' || child.tagName === 'TH');
    return siblings.length === 1;
  }
  return false;
}

function properties(source, dropWidthPriority = false) {
  return allowed.flatMap(key => {
    const value = source.getPropertyValue(key);
    if (!value || /url\s*\(/i.test(value)) return [];
    const priority = dropWidthPriority && (key === 'width' || key === 'max-width' || key === 'min-width')
      ? ''
      : source.getPropertyPriority(key);
    return [[key, value, priority]];
  });
}

function copy(source, target, dropWidthPriority = false) {
  for (const [key, value, priority] of properties(source, dropWidthPriority)) {
    target.setProperty(key, value, priority);
  }
}

function copyRules(rules, target, remaining, depth = 0) {
  for (const rule of rules) {
    if (remaining.left-- <= 0) return;
    if (rule.type === 1) {
      const index = target.insertRule(`${rule.selectorText} {}`, target.cssRules.length);
      copy(rule.style, target.cssRules[index].style);
      const wideWidth = isWideConstraint(rule.style.getPropertyValue('width'));
      const wideMaxWidth = isWideConstraint(rule.style.getPropertyValue('max-width'));
      if (wideWidth || wideMaxWidth) {
        try {
          const overrideIndex = target.insertRule(
            `:root[data-message-width="full"] :is(${rule.selectorText}):not(img) {}`,
            target.cssRules.length,
          );
          const overrideStyle = target.cssRules[overrideIndex].style;
          if (wideWidth) overrideStyle.setProperty('width', '100%', 'important');
          overrideStyle.setProperty('max-width', '100%', 'important');
        } catch {
          // Ignore selectors that cannot be wrapped in :is().
        }
      }
    } else if (rule.type === 4 && depth < 2) {
      const index = target.insertRule(`@media ${rule.conditionText} {}`, target.cssRules.length);
      copyRules(rule.cssRules, target.cssRules[index], remaining, depth + 1);
    }
  }
}

function markFullWidthContainers(root) {
  if (!root) return;
  for (const node of root.querySelectorAll('table, div, center, section, article, main, header, footer, td, th')) {
    if (!isContainerElement(node)) continue;
    const wideWidth = isWideConstraint(node.getAttribute('width'))
      || isWideConstraint(node.style.getPropertyValue('width'));
    if (wideWidth) {
      node.dataset.mailoFullWidth = '';
    } else if (isWideConstraint(node.style.getPropertyValue('max-width'))) {
      node.dataset.mailoFullMaxWidth = '';
    }
  }
}

export function applyEmailWidth(doc, width = 'centered') {
  if (doc?.documentElement) doc.documentElement.dataset.messageWidth = width === 'full' ? 'full' : 'centered';
}

export function fitEmailZoom(doc) {
  if (!doc?.body || !doc?.documentElement) return;
  doc.body.style.zoom = '';
  const available = doc.documentElement.clientWidth || 0;
  const raw = doc.documentElement.scrollWidth || 0;
  if (available > 0 && raw > available + 1) {
    const content = doc.getElementById?.('email-content');
    const padRight = content
      ? parseFloat(doc.defaultView?.getComputedStyle?.(content)?.paddingRight) || 0
      : 0;
    const scale = Math.max(0.45, Math.min(1, available / (raw + padRight)));
    doc.body.style.zoom = String(scale);
  }
}

function authoredStyle(doc, raw) {
  const probe = doc.createElement('span');
  probe.style.cssText = raw;
  return probe.style;
}

export function hideOrphanedEmailMetadata(fragment, styles, sender = '') {
  // Older caches can contain unwrapped document titles or inbox preview text.
  const [preview, body] = fragment.childNodes;
  if (preview?.nodeType !== 3 || body?.nodeType !== 1) return;
  const text = preview.textContent.replace(/[\u034f\u200b-\u200d\u2060\ufeff]/g, '').trim();
  if (!text || text.length > 240) return;
  if (sender && text.toLowerCase() === `email from ${sender.trim().toLowerCase()}`) {
    preview.remove();
    return;
  }
  const hiddenPreheader = /(?:^|})\s*\.preheader_nonvisible\s*\{[^{}]*?\bdisplay\s*:\s*none\s*(?:!\s*important\s*)?(?:;|})/i;
  if (['DIV', 'TABLE', 'CENTER'].includes(body.tagName) && hiddenPreheader.test(styles)
      && !fragment.querySelector('.preheader_nonvisible')) preview.remove();
}

export function takeInlineStyles(fragment) {
  return Array.from(fragment.querySelectorAll('[style]'), node => {
    const raw = node.getAttribute('style');
    node.removeAttribute('style');
    return [node, raw];
  });
}

export function prepareEmailStyle(doc, styledNodes, formatted) {
  for (const [node, raw] of styledNodes) {
    const dropPriority = isContainerElement(node) || node.tagName === 'TD' || node.tagName === 'TH' || node.tagName === 'IMG';
    copy(authoredStyle(doc, raw), node.style, dropPriority);
  }

  if (formatted.bodyClass) doc.body.className = formatted.bodyClass;
  if (formatted.bodyBackground) doc.body.style.setProperty('background-color', formatted.bodyBackground);
  if (formatted.bodyStyle) copy(authoredStyle(doc, formatted.bodyStyle), doc.body.style, true);
  markFullWidthContainers(doc.getElementById?.('email-content') ?? doc.body);

  if (!formatted.styles) return;
  const Sheet = doc.defaultView.CSSStyleSheet;
  if (typeof Sheet?.prototype.replaceSync !== 'function') return;
  const source = new Sheet();
  const output = new Sheet();
  try {
    source.replaceSync(formatted.styles);
    copyRules(source.cssRules, output, { left: 800 });
    doc.adoptedStyleSheets = [output];
  } catch {
    // The safe inline layout is still available if the engine rejects a sender stylesheet.
  }
}

function parseColor(value) {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/i.exec(String(value ?? '').trim());
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : Number(m[4]);
  return { r: +m[1], g: +m[2], b: +m[3], a };
}

function luminance({ r, g, b }) {
  const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Sender styles can lose their dark backgrounds (shorthand/images are stripped), leaving
// light text on the light frame. Replace unreadable text colours with the reader ink.
export function repairEmailContrast(doc) {
  const view = doc?.defaultView;
  const root = doc?.getElementById?.('email-content');
  if (!view || !root) return;
  const page = parseColor(view.getComputedStyle(doc.body).backgroundColor);
  const fallback = page && page.a > 0 ? page : { r: 247, g: 243, b: 235, a: 1 };
  const background = node => {
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
      const c = parseColor(view.getComputedStyle(n).backgroundColor);
      if (c && c.a > 0.5) return c;
    }
    return fallback;
  };
  for (const node of root.querySelectorAll('*')) {
    if (![...node.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const color = parseColor(view.getComputedStyle(node).color);
    if (!color || color.a === 0) continue;
    const bg = background(node);
    if (contrastRatio(color, bg) >= 3) continue;
    const dark = luminance(bg) < 0.4;
    node.style.setProperty('color', dark ? '#f7f3eb' : '#342f29', 'important');
  }
}
