import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replyAllRecipients } from '../src/reply-recipients.js';

test('reply all uses Reply-To and deduplicates visible To and Cc without adding the account or Bcc', () => {
  const message = {
    address: 'writer@example.com', replyTo: 'replies@example.com',
    to: 'ME@example.com, Ada@Example.org, replies@example.com',
    cc: 'Ada@example.org, Bea@example.org, me@example.com', bcc: 'private@example.org',
  };
  assert.deepEqual(replyAllRecipients(message, 'me@example.com'), {
    to: 'replies@example.com, Ada@Example.org', cc: 'Bea@example.org',
  });
});

test('direct replies and duplicates hide reply all', () => {
  assert.equal(replyAllRecipients({ address: 'direct@example.org', to: 'me@example.com', cc: 'DIRECT@example.org' }, 'me@example.com'), null);
  assert.equal(replyAllRecipients({ address: 'me@example.com', to: 'direct@example.org' }, 'me@example.com'), null);
});

test('when replying to a message from yourself, the original recipients remain and Cc is preserved', () => {
  const message = { address: 'me@example.com', cc: 'alex@example.org, pia@example.org' };
  assert.deepEqual(replyAllRecipients(message, 'me@example.com'),
    { to: 'alex@example.org', cc: 'pia@example.org' });
});
