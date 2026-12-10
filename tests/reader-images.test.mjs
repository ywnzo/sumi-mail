import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReader } from '../src/render.js';

test('message menu exposes the original decoded text even without a formatted body', () => {
  const elements = { 'reader-content': {}, 'reader-toolbar': {} };
  const old = globalThis.document;
  globalThis.document = { getElementById: id => elements[id] };
  try {
    renderReader({ id: 'plain', account: 'mailbox', address: 'sender@example.com',
      sender: 'Sender', subject: 'Subject', body: 'Hello', date: '', attachments: [] }, 0, 1);
    const markup = elements['reader-content'].innerHTML;
    assert.doesNotMatch(markup, /id="letter-format-trigger"[^>]*\bhidden\b/);
    assert.match(markup, /id="letter-format"[^>]*>[\s\S]*data-action="toggle-original"[^>]*>[\s\S]*View original text/);
    assert.match(markup, /<pre id="letter-original"[^>]*\bhidden\b/);
  } finally {
    globalThis.document = old;
  }
});

test('the show images control is outside the format popover and below its trigger', () => {
  const elements = { 'reader-content': {}, 'reader-toolbar': {} };
  const old = globalThis.document;
  globalThis.document = { getElementById: id => elements[id] };
  try {
    renderReader({ id: 'example', account: 'mailbox', address: 'sender@example.com',
      sender: 'Sender', subject: 'Subject', body: 'Hello', date: '', attachments: [] }, 0, 1);
    const markup = elements['reader-content'].innerHTML;
    const trigger = markup.indexOf('id="letter-format-trigger"');
    const show = markup.indexOf('id="load-email-images"');
    const popover = markup.indexOf('id="letter-format"');
    assert.ok(trigger >= 0 && trigger < show && show < popover);
    assert.match(markup, /id="load-email-images"[^>]*>[^<]*(?:<svg.*?<\/svg>)?<span>Show images<\/span>/s);
    assert.ok(markup.indexOf('id="sender-image-preference"') > popover);
  } finally {
    globalThis.document = old;
  }
});

test('inbox avatars prefer an exact contact, then a message-specific BIMI logo and initials', async () => {
  const { messageAvatar } = await import('../src/render.js');
  const photo = 'data:image/png;base64,cGhvdG8=';
  const logo = 'data:image/png;base64,bG9nbw==';
  const avatars = { photos: { 'Sender@example.com': photo }, logos: { message: logo } };
  const message = { id: 'message', folder: 'inbox', address: 'Sender@EXAMPLE.COM' };
  assert.equal(messageAvatar(message, avatars), photo);
  assert.equal(messageAvatar({ ...message, address: 'Other@example.com' }, avatars), logo);
  assert.equal(messageAvatar({ ...message, id: 'spoofed', address: 'Other@example.com' }, avatars), '');
  assert.equal(messageAvatar({ ...message, folder: 'sent' }, avatars), '');
  assert.equal(messageAvatar(message, { ...avatars, photos: { 'Sender@example.com': 'https://example.com/p.png' } }), '');
});

test('reply and forward live in the top toolbar with edit available for local drafts', () => {
  const elements = { 'reader-content': {}, 'reader-toolbar': {} };
  const old = globalThis.document;
  globalThis.document = { getElementById: id => elements[id] };
  try {
    const message = { id: 'example', account: 'mailbox', address: 'sender@example.com',
      sender: 'Sender', subject: 'Subject', body: 'Hello', date: '', attachments: [] };
    renderReader(message, 0, 1);
    for (const action of ['reply', 'forward']) {
      assert.match(elements['reader-toolbar'].innerHTML, new RegExp(`data-action="${action}"`));
      assert.doesNotMatch(elements['reader-content'].innerHTML, new RegExp(`data-action="${action}"`));
    }
    renderReader({ ...message, folder: 'drafts' }, 0, 1);
    assert.match(elements['reader-toolbar'].innerHTML, /data-action="edit"/);
    assert.doesNotMatch(elements['reader-toolbar'].innerHTML, /data-action="(?:reply|forward)"/);
  } finally {
    globalThis.document = old;
  }
});

test('reply all appears immediately after reply only when there are extra recipients', () => {
  const elements = { 'reader-content': {}, 'reader-toolbar': {} };
  const old = globalThis.document;
  globalThis.document = { getElementById: id => elements[id] };
  try {
    const message = { id: 'example', account: 'mailbox', address: 'sender@example.com',
      sender: 'Sender', subject: 'Subject', body: 'Hello', date: '', attachments: [], to: 'me@example.com' };
    renderReader(message, 0, 1, true, 'me@example.com');
    assert.doesNotMatch(elements['reader-toolbar'].innerHTML, /data-action="reply-all"/);
    renderReader({ ...message, cc: 'guest@example.com' }, 0, 1, true, 'me@example.com');
    assert.deepEqual([...elements['reader-toolbar'].innerHTML.matchAll(/data-action="(reply|reply-all|forward)"/g)]
      .map(match => match[1]), ['reply', 'reply-all', 'forward']);
  } finally {
    globalThis.document = old;
  }
});

test('cached domain logos cover multiple senders without overriding trusted avatars', async () => {
  const { messageAvatar } = await import('../src/render.js');
  const domainLogo = 'data:image/png;base64,YnJhbmQ=';
  const verified = 'data:image/png;base64,YmltaQ==';
  const avatars = { photos: {}, logos: { verified }, domains: { 'example.com': domainLogo } };
  const message = { id: 'one', folder: 'inbox', address: 'Jana@EXAMPLE.COM' };
  assert.equal(messageAvatar(message, avatars), domainLogo);
  assert.equal(messageAvatar({ ...message, address: 'petr@example.com' }, avatars), domainLogo);
  assert.equal(messageAvatar({ ...message, id: 'verified' }, avatars), verified);
  assert.equal(messageAvatar({ ...message, address: 'user@evil.example.com' }, avatars), '');
  assert.equal(messageAvatar({ ...message, folder: 'drafts' }, avatars), '');
  assert.equal(messageAvatar(message, { ...avatars, domains: { 'example.com': 'https://example.com/logo.png' } }), '');
});
