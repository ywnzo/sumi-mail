import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { recipientToken, insertRecipient } from '../src/recipient-token.js';

test('completes the address at the caret and preserves other recipients', () => {
  const value = 'first@example.com,  mika, last@example.com';
  const token = recipientToken(value, value.indexOf(', last'));
  assert.equal(token.query, 'mika');
  assert.equal(insertRecipient(value, token, 'mika@example.com').value,
    'first@example.com,  mika@example.com, last@example.com');
});

test('appends a separator after completing the final recipient', () => {
  const value = 'first@example.com, mi';
  assert.deepEqual(insertRecipient(value, recipientToken(value, value.length), 'mika@example.com'),
    { value: 'first@example.com, mika@example.com, ', caret: 37 });
});
