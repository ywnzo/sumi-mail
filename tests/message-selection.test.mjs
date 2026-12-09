import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectionRange, moveSelection } from '../src/message-selection.js';

const rows = [
  { id: 'a', folder: 'inbox' }, { id: 'draft', folder: 'drafts' },
  { id: 'b', folder: 'archive' }, { id: 'c', folder: 'inbox' },
];

test('a range follows displayed order and excludes drafts', () => {
  assert.deepEqual(selectionRange(rows, 'c', 'a').map(message => message.id), ['a', 'b', 'c']);
  assert.deepEqual(selectionRange(rows, 'missing', 'b').map(message => message.id), ['b']);
});

test('bulk moves include only selected visible ids with their original folder', () => {
  assert.deepEqual(moveSelection(rows, new Set(['a', 'b', 'draft', 'hidden']), 'archive'),
    [{ id: 'a', folder: 'inbox' }]);
  assert.deepEqual(moveSelection(rows, new Set(['a', 'b']), 'trash'),
    [{ id: 'a', folder: 'inbox' }, { id: 'b', folder: 'archive' }]);
});
