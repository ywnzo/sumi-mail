import { accountDefaults } from './account-defaults.js';
import { icon } from './icons.js';
import { $ } from './render.js';

const dialog = $('account-setup');
const identityForm = $('setup-identity-form');
const connectionForm = $('setup-connection-form');
const emailInput = $('setup-email');
const passwordInput = $('setup-password');
const revealButton = dialog.querySelector('[data-setup-action="reveal"]');
const closeButton = dialog.querySelector('.setup-close');
const serverButton = dialog.querySelector('[data-setup-action="servers"]');
const serverFields = $('setup-server-fields');
const formError = $('setup-error');

export function createAccountSetup({ connect, activate, onError }) {
  let firstRun = false;
  let page = 'welcome';
  let configuredAddress = '';
  let connected;

  function show(next, focus) {
    page = next;
    for (const section of dialog.querySelectorAll('[data-setup-page]')) {
      section.hidden = section.dataset.setupPage !== next;
    }
    const heading = $(`setup-${next}-title`);
    dialog.setAttribute('aria-labelledby', heading.id);
    closeButton.disabled = next === 'checking';
    dialog.querySelector('.setup-main').scrollTop = 0;
    (focus || heading).focus({ preventScroll: true });
  }

  function showServers(open) {
    serverFields.hidden = !open;
    serverButton.setAttribute('aria-expanded', String(open));
  }

  function showPassword(open) {
    passwordInput.type = open ? 'text' : 'password';
    revealButton.setAttribute('aria-pressed', String(open));
    revealButton.innerHTML = icon(open ? 'eyeOff' : 'eye');
  }

  function configure(email) {
    const defaults = accountDefaults(email);
    $('setup-address').textContent = email;
    $('setup-unsupported').hidden = !defaults.requiresOAuth;
    connectionForm.hidden = defaults.requiresOAuth;
    if (configuredAddress !== email) {
      for (const key of ['username', 'smtpUsername', 'imapHost', 'imapPort', 'smtpHost', 'smtpPort', 'smtpSecurity']) {
        connectionForm.elements[key].value = defaults[key];
      }
      passwordInput.value = '';
      showPassword(false);
      showServers(!defaults.provider);
      configuredAddress = email;
    }
    $('setup-password-help').textContent = defaults.help;
    $('setup-server-label').textContent = defaults.provider
      ? `${defaults.provider} server settings` : 'Manual server settings';
    formError.textContent = '';
    show('connection', defaults.requiresOAuth ? undefined : passwordInput);
  }

  function open(welcome = false) {
    if (dialog.open) return;
    firstRun = welcome;
    connected = undefined;
    configuredAddress = '';
    identityForm.reset();
    connectionForm.reset();
    formError.textContent = '';
    showPassword(false);
    dialog.showModal();
    show(welcome ? 'welcome' : 'identity', welcome ? dialog.querySelector('[data-setup-action="start"]') : emailInput);
  }

  async function finish() {
    if (page === 'checking') return;
    const account = connected;
    if (firstRun) localStorage.setItem('mailo.onboarded', '1');
    dialog.close();
    if (account) {
      try { await activate(account); }
      catch (error) { onError(error); }
    }
  }

  identityForm.addEventListener('submit', event => {
    event.preventDefault();
    configure(emailInput.value.trim());
  });

  connectionForm.addEventListener('invalid', event => {
    if (serverFields.contains(event.target)) showServers(true);
  }, true);

  const smtpSecurity = connectionForm.elements.smtpSecurity;
  const smtpPort = connectionForm.elements.smtpPort;
  smtpSecurity.addEventListener('change', () => {
    if (['', '465', '587'].includes(smtpPort.value)) {
      smtpPort.value = smtpSecurity.value === 'starttls' ? '587' : '465';
    }
  });

  connectionForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (page !== 'connection' || connectionForm.hidden) return;
    const { password, ...details } = Object.fromEntries(new FormData(connectionForm));
    for (const field of Object.keys(details)) details[field] = details[field].trim();
    const account = {
      ...details, id: crypto.randomUUID(), email: configuredAddress,
      name: details.name || configuredAddress,
      imapPort: Number(details.imapPort), smtpPort: Number(details.smtpPort),
    };
    showPassword(false);
    show('checking');
    try {
      await connect(account, password);
      connected = account;
      passwordInput.value = '';
      $('setup-success-detail').textContent = `${account.email} is ready. Sumi will start syncing when you open your inbox.`;
      show('success');
    } catch (error) {
      show('connection');
      formError.textContent = typeof error === 'string' ? error : error?.message || 'Connection failed. Check your settings and try again.';
    }
  });

  dialog.addEventListener('click', event => {
    const action = event.target.closest('button[data-setup-action]')?.dataset.setupAction;
    switch (action) {
      case 'start': return show('identity', emailInput);
      case 'edit-email':
        showPassword(false);
        return show('identity', emailInput);
      case 'back': return firstRun ? show('welcome') : void finish();
      case 'reveal': return showPassword(passwordInput.type === 'password');
      case 'servers': return showServers(serverFields.hidden);
      case 'close': case 'finish': return void finish();
    }
  });

  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    void finish();
  });
  dialog.addEventListener('close', () => {
    passwordInput.value = '';
  });
  return { open };
}
