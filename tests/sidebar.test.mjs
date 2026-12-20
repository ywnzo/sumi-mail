import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderNavigation } from '../src/render.js';

const indexHtml = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const styleCss = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
const sidebarMarkup = indexHtml.match(/<aside class="sidebar"[\s\S]*?<\/aside>/)?.[0] ?? '';

test('sidebar omits brand header, utility clutter, profile footer, and duplicate toggle', () => {
  assert.ok(sidebarMarkup.length > 0);
  assert.doesNotMatch(sidebarMarkup, /class="brand"/);
  assert.doesNotMatch(sidebarMarkup, /class="[^"]*\bsidebar-toggle\b/);
  assert.doesNotMatch(sidebarMarkup, /data-action="(?:extensions|contacts|shortcuts)"/);
  assert.doesNotMatch(sidebarMarkup, /id="profile"/);
  assert.match(sidebarMarkup, /data-action="compose"/);
  assert.match(sidebarMarkup, /id="folders"/);
  assert.match(sidebarMarkup, /id="extension-nav"/);
  assert.match(sidebarMarkup, /data-action="settings"/);
});

test('window chrome has the single sidebar toggle and settings only offer expanded or icons-only', () => {
  const chrome = indexHtml.match(/<header class="window-chrome"[\s\S]*?<\/header>/)?.[0] ?? '';
  assert.match(chrome, /class="[^"]*\bsidebar-toggle\b[^"]*"[^>]*data-action="navigation"/);
  assert.doesNotMatch(indexHtml, /data-action="show-sidebar"/);
  const select = indexHtml.match(/<select id="sidebar-mode">[\s\S]*?<\/select>/)?.[0] ?? '';
  assert.match(select, /value="expanded"/);
  assert.match(select, /value="collapsed"/);
  assert.doesNotMatch(select, /value="hidden"/);
});

test('renderNavigation omits section headings and does not depend on profile elements', () => {
  const elements = { folders: {}, labels: {} };
  const old = globalThis.document;
  globalThis.document = { getElementById: id => elements[id] };
  try {
    renderNavigation({
      account: { id: 'demo', name: 'Hana Mori', email: 'hana@example.com' },
      folder: 'inbox',
      messages: [{ folder: 'inbox', unread: true }],
    });
    assert.doesNotMatch(elements.folders.innerHTML, /nav-heading/);
    assert.doesNotMatch(elements.labels.innerHTML, /nav-heading/);
    assert.match(elements.folders.innerHTML, /data-value="inbox"/);
  } finally {
    globalThis.document = old;
  }
});

test('narrow window widths move compose button to the right end of list-tools', () => {
  const listTools = indexHtml.match(/<div class="list-tools">[\s\S]*?<\/div>/)?.[0] ?? '';
  const actions = [...listTools.matchAll(/data-action="([^"]+)"/g)].map(match => match[1]);
  assert.equal(actions[0], 'sync');
  assert.equal(actions.at(-1), 'compose');
  assert.match(styleCss, /\.list-compose\s*\{[^}]*display:\s*none/);
  const narrowBlock = styleCss.match(/@media \(max-width: 790px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(narrowBlock, /\.list-compose\s*\{[^}]*display:\s*inline-grid/);
  assert.match(narrowBlock, /\.sidebar\s+\.compose-button\s*\{[^}]*display:\s*none/);
});
