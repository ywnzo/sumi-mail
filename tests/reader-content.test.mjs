import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameReaderContent } from '../src/reader-content.js';

const message = {
  id: 'fixture', account: 'mailbox', subject: 'Map update', body: 'View the city map.',
  folder: 'inbox', htmlVersion: 2, unread: true, starred: false,
  attachments: [{ name: 'map.png', size: 125 }],
};

test('read and star updates retain the open message and its scroll position', () => {
  const refreshed = structuredClone(message);
  refreshed.unread = false;
  refreshed.starred = true;
  assert.equal(sameReaderContent(message, refreshed), true);
});

test('a different message, revised body, refreshed HTML, or new attachment changes the reader', () => {
  for (const change of [
    { id: 'second' }, { body: 'New map' }, { htmlVersion: 0 },
    { attachments: [{ name: 'map.png', size: 126 }] },
  ]) assert.equal(sameReaderContent(message, { ...message, ...change }), false);
});

test('hides orphaned newsletter preheaders without deleting visible message text', async () => {
  const { hideOrphanedEmailMetadata } = await import('../src/email-style.js');
  const styles = '.preheader_nonvisible { display: none; }';
  function fragment(text, hasWrapper = false, firstTag = 'DIV') {
    const preview = { nodeType: 3, textContent: text, remove() { this.removed = true; } };
    return {
      childNodes: [preview, { nodeType: 1, tagName: firstTag }],
      querySelector: () => hasWrapper,
      preview,
    };
  }
  const orphan = fragment('\nFind out what’s new 🔍 \u200c\u00a0');
  hideOrphanedEmailMetadata(orphan, styles);
  assert.equal(orphan.preview.removed, true);
  for (const [candidate, css] of [
    [fragment('This is ordinary visible text'), ''],
    [fragment('Visible greeting', true), styles],
    [fragment('Visible heading'), '.preheader_nonvisible { display: block; }'],
    [fragment('The first line of a long text message '.repeat(30)), styles],
    [fragment('Text with inline markup', false, 'STRONG'), styles],
  ]) {
    hideOrphanedEmailMetadata(candidate, css);
    assert.equal(candidate.preview.removed, undefined);
  }
});

test('hides the leaked document title when it matches the sender and precedes the body', async () => {
  const { hideOrphanedEmailMetadata } = await import('../src/email-style.js');
  const candidate = text => {
    const preview = { nodeType: 3, textContent: text, remove() { this.removed = true; } };
    return { childNodes: [preview, { nodeType: 1, tagName: 'IMG' }, { nodeType: 1, tagName: 'DIV' }],
      querySelector: () => false, preview };
  };
  const title = candidate('\nEmail from G2A.COM\n');
  hideOrphanedEmailMetadata(title, '', 'G2A.COM');
  assert.equal(title.preview.removed, true);
  const greeting = candidate('\nEmail from G2A.COM regarding your order.\n');
  hideOrphanedEmailMetadata(greeting, '', 'G2A.COM');
  assert.equal(greeting.preview.removed, undefined);
});
