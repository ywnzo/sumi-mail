import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountDefaults } from '../src/account-defaults.js';

test('a provider preset matches its exact domain without rewriting the account address', () => {
  const gmail = accountDefaults('Reader@GMAIL.COM');
  assert.equal(gmail.provider, 'Gmail');
  assert.equal(gmail.imapHost, 'imap.gmail.com');
  assert.equal(gmail.smtpHost, 'smtp.gmail.com');
  assert.equal(gmail.username, '');

  for (const address of ['reader@fakegmail.com', 'reader@gmail.com.example', 'reader@team.fastmail.com']) {
    const custom = accountDefaults(address);
    assert.equal(custom.provider, '');
    assert.equal(custom.imapHost, '');
    assert.equal(custom.smtpHost, '');
  }
});

test('iCloud uses the incoming mailbox name and separate full outgoing username', () => {
  const cloud = accountDefaults('hana@icloud.com');
  assert.equal(cloud.username, 'hana');
  assert.equal(cloud.smtpUsername, 'hana@icloud.com');
  assert.equal(cloud.smtpSecurity, 'starttls');
  assert.equal(cloud.smtpPort, 587);
});

test('Outlook aliases surface the OAuth requirement without filling password endpoints', () => {
  for (const domain of ['outlook.com', 'hotmail.com', 'live.com', 'msn.com']) {
    const outlook = accountDefaults(`hana@${domain}`);
    assert.equal(outlook.requiresOAuth, true);
    assert.equal(outlook.imapHost, '');
    assert.equal(outlook.smtpHost, '');
  }
});
