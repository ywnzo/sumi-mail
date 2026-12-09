const gmail = {
  provider: 'Gmail', imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com',
  help: 'Use a Google app password if your account allows one.',
};
const yahoo = {
  provider: 'Yahoo Mail', imapHost: 'imap.mail.yahoo.com', smtpHost: 'smtp.mail.yahoo.com',
  help: 'Generate an app password in Yahoo Account Security.',
};
const icloud = {
  provider: 'iCloud Mail', imapHost: 'imap.mail.me.com', smtpHost: 'smtp.mail.me.com',
  smtpPort: 587, smtpSecurity: 'starttls',
  help: 'Generate an app-specific password in your Apple Account.',
};
const fastmail = {
  provider: 'Fastmail', imapHost: 'imap.fastmail.com', smtpHost: 'smtp.fastmail.com',
  help: 'Create a mail app password in Fastmail settings.',
};
const outlook = { provider: 'Outlook', requiresOAuth: true };
const providers = new Map([
  ['gmail.com', gmail], ['googlemail.com', gmail],
  ['yahoo.com', yahoo], ['ymail.com', yahoo], ['rocketmail.com', yahoo],
  ['icloud.com', icloud], ['me.com', icloud], ['mac.com', icloud],
  ['fastmail.com', fastmail], ['fastmail.fm', fastmail],
  ['outlook.com', outlook], ['hotmail.com', outlook], ['live.com', outlook], ['msn.com', outlook],
]);

export function accountDefaults(email) {
  const at = email.lastIndexOf('@');
  const preset = providers.get(email.slice(at + 1).toLowerCase());
  return {
    provider: '', imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 465,
    smtpSecurity: 'tls', username: '', smtpUsername: '', requiresOAuth: false,
    help: 'Use your provider’s app password if it requires one.',
    ...preset,
    ...(preset === icloud && { username: email.slice(0, at), smtpUsername: email }),
  };
}
