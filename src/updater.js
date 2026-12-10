import { call } from './api.js';
import { $ } from './render.js';

const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

export function linuxUpdaterPlatform(userAgent) {
  return /\bLinux\b/i.test(userAgent) && /\b(?:x86_64|amd64)\b/i.test(userAgent);
}

export async function initLinuxUpdater({ errorMessage }) {
  const checkButton = $('update-check');
  const checkStatus = $('update-check-status');
  const dialog = $('linux-update');
  const detail = $('update-detail');
  const installStatus = $('update-install-status');
  const later = $('update-later');
  const install = $('update-install');
  let automaticOffer;
  let offeredVersion;
  let availableVersion;
  let installedVersion;
  let installing = false;
  let lastCheck = 0;

  function offer(version) {
    availableVersion = version;
    detail.textContent = `Sumi ${version} is ready to install from GitHub.`;
    installStatus.textContent = '';
    dialog.showModal();
  }

  function showPendingOffer() {
    if (!automaticOffer || document.hidden || document.querySelector('dialog[open]')) return;
    offeredVersion = automaticOffer;
    automaticOffer = null;
    offer(offeredVersion);
  }

  async function check(manual = false) {
    if (checkButton.disabled || installing) return;
    if (!manual && (document.hidden || Date.now() - lastCheck < CHECK_INTERVAL)) return;
    checkButton.disabled = true;
    lastCheck = Date.now();
    checkStatus.textContent = 'Checking GitHub…';
    try {
      const version = await call('check_linux_update');
      checkStatus.textContent = version ? `Sumi ${version} is available.` : 'No newer Linux update is available.';
      if (version && manual) {
        automaticOffer = null;
        offeredVersion = version;
        offer(version);
      } else {
        automaticOffer = version !== offeredVersion ? version : null;
        showPendingOffer();
      }
    } catch (error) {
      checkStatus.textContent = errorMessage(error);
    } finally {
      checkButton.disabled = Boolean(installedVersion);
    }
  }

  checkButton.addEventListener('click', () => void check(true));
  dialog.addEventListener('cancel', event => { if (installing) event.preventDefault(); });
  install.addEventListener('click', async () => {
    installing = true;
    install.disabled = true;
    later.disabled = true;
    installStatus.textContent = 'Downloading and verifying the update…';
    try {
      await call('install_linux_update', { version: availableVersion });
      installedVersion = availableVersion;
      checkButton.disabled = true;
      checkStatus.textContent = `Sumi ${installedVersion} installed. Quit and reopen Sumi to use it.`;
      installStatus.textContent = checkStatus.textContent;
      install.hidden = true;
      later.textContent = 'Done';
    } catch (error) {
      installStatus.textContent = errorMessage(error);
      install.disabled = false;
    } finally {
      later.disabled = false;
      later.focus();
      installing = false;
    }
  });

  try {
    if (!await call('linux_updates_supported')) {
      checkStatus.textContent = 'In-app updates are available for the portable Linux release from GitHub.';
      return;
    }
    checkButton.disabled = false;
    document.addEventListener('close', showPendingOffer, true);
    document.addEventListener('visibilitychange', () => {
      showPendingOffer();
      void check();
    });
    window.setInterval(() => void check(), CHECK_INTERVAL);
    void check();
  } catch (error) {
    checkStatus.textContent = errorMessage(error);
  }
}
