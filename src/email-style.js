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

function properties(source) {
  return allowed.flatMap(key => {
    const value = source.getPropertyValue(key);
    if (!value || /url\s*\(/i.test(value)) return [];
    return [[key, value, source.getPropertyPriority(key)]];
  });
}

function copy(source, target) {
  for (const [key, value, priority] of properties(source)) target.setProperty(key, value, priority);
}

function copyRules(rules, target, remaining, depth = 0) {
  for (const rule of rules) {
    if (remaining.left-- <= 0) return;
    if (rule.type === 1) {
      const index = target.insertRule(`${rule.selectorText} {}`, target.cssRules.length);
      copy(rule.style, target.cssRules[index].style);
    } else if (rule.type === 4 && depth < 2) {
      const index = target.insertRule(`@media ${rule.conditionText} {}`, target.cssRules.length);
      copyRules(rule.cssRules, target.cssRules[index], remaining, depth + 1);
    }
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
  for (const [node, raw] of styledNodes) copy(authoredStyle(doc, raw), node.style);

  if (formatted.bodyClass) doc.body.className = formatted.bodyClass;
  if (formatted.bodyBackground) doc.body.style.setProperty('background-color', formatted.bodyBackground);
  if (formatted.bodyStyle) copy(authoredStyle(doc, formatted.bodyStyle), doc.body.style);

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
