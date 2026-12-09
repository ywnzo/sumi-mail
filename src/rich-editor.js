const allowed = new Set(['A', 'B', 'BLOCKQUOTE', 'BR', 'CODE', 'DIV', 'EM', 'I', 'LI', 'OL',
  'P', 'PRE', 'S', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'U', 'UL']);
const discard = new Set(['HEAD', 'TITLE', 'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'SVG', 'MATH', 'TEMPLATE']);
const fonts = ['Arial', 'Georgia', 'Verdana', 'Times New Roman', 'Courier New'];
const fontPixels = [10, 13, 16, 18, 24, 32, 48];
const canonical = { B: 'strong', I: 'em', STRIKE: 's' };
const toggles = ['bold', 'italic', 'underline', 'insertUnorderedList', 'insertOrderedList'];

function webLink(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function appendFormatting(node, target, depth = 0) {
  const doc = target.ownerDocument;
  if (node.nodeType === 3) {
    target.append(doc.createTextNode(node.data));
    return;
  }
  if (node.nodeType !== 1 || discard.has(node.tagName)) return;
  if (depth >= 80) {
    target.append(doc.createTextNode(node.textContent));
    return;
  }
  const link = node.tagName === 'A' ? webLink(node.getAttribute('href')) : '';
  if (allowed.has(node.tagName) && (node.tagName !== 'A' || link)) {
    const element = doc.createElement(canonical[node.tagName] || node.tagName.toLowerCase());
    if (link) element.href = link;
    target.append(element);
    target = element;
  }
  if (node.tagName === 'FONT' || node.tagName === 'SPAN') {
    const sourceFace = (node.getAttribute('face') || node.style.fontFamily)
      .split(',')[0].replace(/["']/g, '').trim().toLowerCase();
    const face = fonts.find(font => font.toLowerCase() === sourceFace);
    const rawSize = Number(node.getAttribute('size'));
    const cssSize = fontPixels.indexOf(Number.parseFloat(node.style.fontSize)) + 1;
    const size = Number.isInteger(rawSize) && rawSize >= 1 && rawSize <= 7 ? rawSize : cssSize;
    if (face || size) {
      const font = doc.createElement('font');
      if (face) font.setAttribute('face', face);
      if (size) font.setAttribute('size', String(size));
      target.append(font);
      target = font;
    }
  }
  if (node.tagName === 'SPAN' && node.hasAttribute('style')) {
    // WebKit can express native formatting with styled spans.
    const { fontWeight, fontStyle, textDecorationLine } = node.style;
    for (const [keep, tag] of [
      [fontWeight === 'bold' || Number(fontWeight) >= 600, 'strong'],
      [fontStyle === 'italic', 'em'],
      [textDecorationLine.includes('underline'), 'u'],
      [textDecorationLine.includes('line-through'), 's'],
    ]) {
      if (!keep) continue;
      const element = doc.createElement(tag);
      target.append(element);
      target = element;
    }
  }
  for (const child of node.childNodes) appendFormatting(child, target, depth + 1);
}

function safeMarkup(doc, nodes) {
  const fragment = doc.createElement('template');
  for (const node of nodes) appendFormatting(node, fragment.content);
  return fragment;
}

function readMarkup(doc, html) {
  const input = doc.createElement('template');
  input.innerHTML = html;
  return safeMarkup(doc, input.content.childNodes);
}

export function createRichEditor(editor, controls, linkDialog) {
  const doc = editor.ownerDocument;
  const linkForm = linkDialog.querySelector('form');
  const linkField = linkForm.elements.url;
  let savedRange;

  function activeRange() {
    const selection = doc.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    return range && editor.contains(range.commonAncestorContainer) ? range : null;
  }

  function rememberSelection() {
    const range = activeRange();
    if (!range) return;
    savedRange = range.cloneRange();
    for (const button of controls.querySelectorAll('[aria-pressed][data-format]')) {
      button.setAttribute('aria-pressed', String(doc.queryCommandState(button.dataset.format)));
    }
  }

  function focus(atStart = false) {
    editor.focus();
    const selection = doc.getSelection();
    const range = doc.createRange();
    if (!atStart && savedRange && editor.contains(savedRange.commonAncestorContainer)) {
      selection.removeAllRanges();
      selection.addRange(savedRange);
      return;
    }
    range.selectNodeContents(editor);
    range.collapse(atStart);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function run(command, value = null) {
    focus();
    // Native editing commands preserve the WebView's undo history and IME behavior.
    doc.execCommand(command, false, value);
    rememberSelection();
  }

  doc.addEventListener('selectionchange', rememberSelection);
  editor.addEventListener('input', rememberSelection);
  controls.addEventListener('mousedown', event => {
    if (event.target.closest('button[data-format]')) event.preventDefault();
  });
  controls.addEventListener('click', event => {
    const button = event.target.closest('button[data-format]');
    if (!button) return;
    const command = button.dataset.format;
    if (command === 'link') {
      rememberSelection();
      linkForm.reset();
      linkField.setCustomValidity('');
      linkDialog.showModal();
    } else if (toggles.includes(command)) run(command);
  });

  controls.addEventListener('change', event => {
    const select = event.target;
    const value = select.value;
    if (select.dataset.format === 'fontName' && fonts.includes(value)) run('fontName', value);
    else if (select.dataset.format === 'fontSize' && /^[1-7]$/.test(value)) run('fontSize', value);
    select.value = '';
  });

  linkField.addEventListener('input', () => linkField.setCustomValidity(''));
  linkForm.addEventListener('submit', event => {
    event.preventDefault();
    if (event.submitter?.value === 'cancel') {
      linkDialog.close('cancel');
      return;
    }
    const url = webLink(linkField.value.trim());
    if (!url) {
      linkField.setCustomValidity('Enter a link starting with https:// or http://.');
      linkField.reportValidity();
      return;
    }
    linkDialog.close('insert');
    focus();
    if (activeRange()?.collapsed === false) run('createLink', url);
    else {
      const anchor = doc.createElement('a');
      anchor.href = url;
      anchor.textContent = url;
      run('insertHTML', anchor.outerHTML);
    }
  });
  linkDialog.addEventListener('close', () => {
    if (linkDialog.returnValue !== 'insert') focus();
    linkDialog.returnValue = '';
  });

  editor.addEventListener('paste', event => {
    event.preventDefault();
    const html = event.clipboardData?.getData('text/html') || '';
    if (html && html.length <= 1_000_000) {
      const safe = readMarkup(doc, html);
      if (safe.content.textContent.trim()) {
        doc.execCommand('insertHTML', false, safe.innerHTML);
        return;
      }
    }
    const text = event.clipboardData?.getData('text/plain');
    if (text) doc.execCommand('insertText', false, text);
  });
  editor.addEventListener('drop', event => event.preventDefault());
  editor.addEventListener('click', event => {
    if (event.target.closest('a')) event.preventDefault();
  });

  return {
    load(body, html) {
      const rich = html ? readMarkup(doc, html).content : null;
      if (rich?.textContent.trim()) editor.replaceChildren(rich);
      else editor.textContent = body || '';
      savedRange = null;
      for (const button of controls.querySelectorAll('[aria-pressed]')) button.setAttribute('aria-pressed', 'false');
      for (const select of controls.querySelectorAll('select')) select.value = '';
    },
    value() {
      const body = editor.innerText;
      if (!body.trim()) return { body: '', html: '' };
      const cleaned = safeMarkup(doc, editor.childNodes);
      const formatted = cleaned.content.querySelector('a, blockquote, code, em, font, ol, pre, s, strong, sub, sup, u, ul');
      return { body, html: formatted ? cleaned.innerHTML.replace(/\r?\n/g, '<br>') : '' };
    },
    focus,
    insertText(text) {
      focus();
      const range = doc.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      savedRange = range;
      run('insertText', editor.innerText.trim() ? `\n\n${text}` : text);
    },
    setLocked(locked) {
      editor.contentEditable = String(!locked);
      editor.setAttribute('aria-readonly', String(locked));
    },
  };
}
