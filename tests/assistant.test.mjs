import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailScope, cleanupIds } from '../src/assistant-policy.js';

const messages = [
  { id: 'm', account: 'a', folder: 'inbox', subject: 'Meeting', body: 'Private body', attachments: [{ name: 'file.txt' }] },
  { id: 'foreign', account: 'b', folder: 'inbox', subject: 'Other account' },
  { id: 'sent', account: 'a', folder: 'sent', subject: 'Sent item' },
];
test('selected access is bound to the exact selected message and account', () => {
  assert.deepEqual(mailScope(messages, 'a', 'm', 'selected').map(item => item.id), ['m']);
  assert.deepEqual(mailScope(messages, 'b', 'm', 'selected'), []);
});
test('recent access is inbox-only and bounded, while explicit all access stays within the mailbox', () => {
  assert.deepEqual(mailScope(messages, 'a', 'm', 'recent').map(item => item.id), ['m']);
  assert.deepEqual(mailScope(messages, 'a', 'm', 'all').map(item => item.id), ['m', 'sent']);
  assert.equal(mailScope(Array.from({ length: 20 }, (_, i) => ({ id: i, account: 'a', folder: 'inbox' })), 'a', null, 'recent').length, 12);
});
test('cleanup snapshots only the inbox of the active mailbox', () => {
  assert.deepEqual(cleanupIds(messages, 'a'), ['m']);
});
