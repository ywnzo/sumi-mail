import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyEmailWidth, fitEmailZoom, prepareEmailStyle, takeInlineStyles } from '../src/email-style.js';

const mailFrameCss = readFileSync(new URL('../src/mail-frame.css', import.meta.url), 'utf8');

function fakeStyle(initial = '') {
  const map = new Map();
  const style = {
    set cssText(raw) {
      map.clear();
      for (const decl of String(raw || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const key = decl.slice(0, colon).trim().toLowerCase();
        const rest = decl.slice(colon + 1).trim();
        const important = /!\s*important$/i.test(rest);
        const value = rest.replace(/\s*!\s*important$/i, '').trim();
        if (key && value) map.set(key, { value, priority: important ? 'important' : '' });
      }
    },
    getPropertyValue: key => map.get(key.toLowerCase())?.value ?? '',
    getPropertyPriority: key => map.get(key.toLowerCase())?.priority ?? '',
    setProperty: (key, value, priority = '') => map.set(key.toLowerCase(), { value, priority }),
    removeProperty: key => map.delete(key.toLowerCase()),
  };
  if (initial) style.cssText = initial;
  return style;
}

function fakeElement(tagName, attrs = {}, children = []) {
  const attributes = new Map(Object.entries(attrs));
  const el = {
    tagName: tagName.toUpperCase(),
    dataset: {},
    style: fakeStyle(),
    children,
    parentElement: null,
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    removeAttribute: name => attributes.delete(name),
    hasAttribute: name => attributes.has(name),
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children) {
          if (selector === '[style]' && child.hasAttribute('style')) results.push(child);
          else if (selector === '*' || selector.toLowerCase().split(',').some(s => s.trim() === child.tagName.toLowerCase())) {
            results.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return results;
    },
  };
  for (const child of children) child.parentElement = el;
  return el;
}

function fakeSheetClass() {
  return class FakeSheet {
    constructor() { this.cssRules = []; }
    replaceSync(css) {
      this.cssRules = [];
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selectorText = match[1].trim();
        const style = fakeStyle(match[2]);
        this.cssRules.push({ type: 1, selectorText, style });
      }
    }
    insertRule(ruleText, index = this.cssRules.length) {
      const match = /^([^{}]+)\{([^{}]*)\}$/.exec(ruleText.trim());
      const rule = { type: 1, selectorText: match[1].trim(), style: fakeStyle(match[2]) };
      this.cssRules.splice(index, 0, rule);
      return index;
    }
  };
}

test('prepareEmailStyle marks wide fixed-width containers for full-width expansion without marking small cells or images', () => {
  const iconCell = fakeElement('td', { width: '40' });
  const textCell = fakeElement('td', { width: '560' });
  const multiRow = fakeElement('tr', {}, [iconCell, textCell]);
  const singleCell = fakeElement('td', { width: '600' });
  const singleRow = fakeElement('tr', {}, [singleCell]);
  const wideTable = fakeElement('table', { width: '600' }, [singleRow, multiRow]);
  const wideCard = fakeElement('div', { style: 'max-width: 620px !important; width: 600px !important; margin: 0 auto;' });
  const narrowButton = fakeElement('div', { style: 'width: 180px;' });
  const heroImage = fakeElement('img', { width: '570', style: 'width: 570px;' });
  const content = fakeElement('main', { id: 'email-content' }, [wideTable, wideCard, narrowButton, heroImage]);

  const doc = {
    documentElement: { dataset: {} },
    body: fakeElement('body', {}, [content]),
    defaultView: { CSSStyleSheet: fakeSheetClass() },
    getElementById: id => (id === 'email-content' ? content : null),
    createElement: tag => fakeElement(tag),
  };

  const inlineStyles = takeInlineStyles(content);
  prepareEmailStyle(doc, inlineStyles, {
    bodyStyle: 'max-width: 600px !important; width: 600px !important;',
    styles: '.wrapper { width: 600px; max-width: 600px !important; } .badge { width: 80px; }',
  });

  assert.equal(wideTable.dataset.mailoFullWidth, '');
  assert.equal(singleCell.dataset.mailoFullWidth, '');
  assert.equal(wideCard.dataset.mailoFullWidth, '');
  assert.equal(wideCard.style.getPropertyPriority('width'), '');
  assert.equal(wideCard.style.getPropertyPriority('max-width'), '');
  assert.equal(doc.body.style.getPropertyPriority('width'), '');
  assert.equal(doc.body.style.getPropertyPriority('max-width'), '');

  assert.equal(iconCell.dataset.mailoFullWidth, undefined);
  assert.equal(textCell.dataset.mailoFullWidth, undefined);
  assert.equal(narrowButton.dataset.mailoFullWidth, undefined);
  assert.equal(heroImage.dataset.mailoFullWidth, undefined);

  const overrideRules = doc.adoptedStyleSheets[0].cssRules.filter(rule =>
    rule.selectorText.includes('data-message-width="full"'));
  assert.equal(overrideRules.length, 1);
  assert.match(overrideRules[0].selectorText, /\.wrapper/);
  assert.doesNotMatch(overrideRules[0].selectorText, /\.badge/);
  assert.equal(overrideRules[0].style.getPropertyValue('width'), '100%');
  assert.equal(overrideRules[0].style.getPropertyPriority('width'), 'important');
  assert.equal(overrideRules[0].style.getPropertyValue('max-width'), '100%');
  assert.equal(overrideRules[0].style.getPropertyPriority('max-width'), 'important');

  applyEmailWidth(doc, 'full');
  assert.equal(doc.documentElement.dataset.messageWidth, 'full');
  applyEmailWidth(doc, 'centered');
  assert.equal(doc.documentElement.dataset.messageWidth, 'centered');
});

test('fitEmailZoom scales overflowing emails proportionally with right padding preserved and resets zoom when space grows', () => {
  const content = {};
  const doc = {
    documentElement: { clientWidth: 520, scrollWidth: 638, dataset: {} },
    body: { style: { zoom: '' } },
    getElementById: id => (id === 'email-content' ? content : null),
    defaultView: { getComputedStyle: () => ({ paddingRight: '12px' }) },
  };
  fitEmailZoom(doc);
  assert.equal(Number(doc.body.style.zoom), 0.8);

  doc.documentElement.clientWidth = 700;
  doc.documentElement.scrollWidth = 650;
  fitEmailZoom(doc);
  assert.equal(doc.body.style.zoom, '');
  assert.match(mailFrameCss, /html\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(mailFrameCss, /html,\s*body\s*\{[^}]*min-width:\s*0\s*!important/);
});

test('refresh button spins its icon while aria-busy is true', () => {
  const styleCss = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.match(styleCss, /\[data-action="sync"\]\[aria-busy="true"\]\s+svg\s*\{[^}]*animation:\s*turn\b/);
});

test('formatted email iframe allows parent-bound event listeners while keeping strict default-src none CSP', () => {
  const formattedMailJs = readFileSync(new URL('../src/formatted-mail.js', import.meta.url), 'utf8');
  assert.match(formattedMailJs, /default-src 'none'/);
  assert.match(formattedMailJs, /setAttribute\('sandbox',\s*'allow-same-origin allow-scripts'\)/);
  assert.match(formattedMailJs, /bindDelegatedLinks\(body\)/);
});
