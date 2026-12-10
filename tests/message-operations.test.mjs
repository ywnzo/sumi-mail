import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileMessageMove, swipeActionFor } from '../src/message-operations.js';

test('partial moves remove confirmed source rows and restore missing failed rows', () => {
  const first = { id: 'one', folder: 'inbox' };
  const failed = { id: 'two', folder: 'archive' };
  const destination = { ...first, folder: 'trash' };
  assert.deepEqual(reconcileMessageMove([first], [first, failed], ['one']), []);
  assert.deepEqual(reconcileMessageMove([destination], [first, failed], ['one'], true), [destination, failed]);
});

test('swipes use the configured action only where it applies', () => {
  const inbox = { folder: 'inbox', unread: true };
  assert.equal(swipeActionFor(inbox, 'archive').action, 'archive');
  assert.equal(swipeActionFor(inbox, 'trash').action, 'trash');
  assert.equal(swipeActionFor(inbox, 'read').action, 'read');
  assert.equal(swipeActionFor({ ...inbox, unread: false }, 'read').action, 'unread');
  assert.equal(swipeActionFor({ folder: 'archive' }, 'archive'), undefined);
  assert.equal(swipeActionFor({ folder: 'drafts' }, 'trash'), undefined);
  assert.equal(swipeActionFor(inbox, 'none'), undefined);
});
