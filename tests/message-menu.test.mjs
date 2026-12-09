import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageMenu } from '../src/message-menu.js';

const item = { id: 'm', folder: 'inbox', address: 'sender@example.org', to: 'me@example.org', cc: 'guest@example.org', unread: true };
const actions = item => messageMenu(item, 'me@example.org').flat().map(action => action[0]);

test('inbox menus offer reply-all, read, and reversible mailbox actions', () => {
  const available = actions(item);
  for (const action of ['open', 'reply', 'reply-all', 'forward', 'read', 'star', 'archive', 'trash', 'copy-sender']) {
    assert.ok(available.includes(action), action);
  }
  assert.ok(!available.includes('inbox'));
});

test('trash and local drafts expose only applicable actions', () => {
  const trash = actions({ ...item, folder: 'trash' });
  assert.ok(trash.includes('inbox'));
  assert.ok(!trash.includes('trash'));
  assert.deepEqual(actions({ ...item, folder: 'drafts' }), ['edit', 'discard']);
});
