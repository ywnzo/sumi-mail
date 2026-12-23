import { call } from './api.js';
import { $ } from './render.js';

const automaticKey = 'sumi.android.autoUpdate';

export function linuxUpdaterPlatform(userAgent) {
  return /\bLinux\b/i.test(userAgent) && /\b(?:x86_64|amd64)\b/i.test(userAgent);
}

export async function initUpdater({ errorMessage, android = false }) {
  const interval = (android ? 1 : 6) * 60 * 60 * 1000;
  const automatic = $('android-auto-update');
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
    if (!manual && (document.hidden || Date.now() - lastCheck < interval || (android && !automatic.checked))) return;
    checkButton.disabled = true;
    lastCheck = Date.now();
    checkStatus.textContent = android ? 'Checking GitHub and preparing any update…' : 'Checking GitHub…';
    try {
      const version = await call(android ? 'check_android_update' : 'check_linux_update');
      checkStatus.textContent = version ? `Sumi ${version} is available.` : 'No newer update is available.';
      if (version && manual) {
        automaticOffer = null;
        offeredVersion = version;
        offer(version);
      } else {
        automaticOffer = version !== offeredVersion && (!android || automatic.checked) ? version : null;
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
    installStatus.textContent = android ? 'Verifying the APK…' : 'Downloading and verifying the update…';
    try {
      if (android) {
        const result = await call('install_android_update', { version: availableVersion });
        installStatus.textContent = result === 'permission'
          ? 'Allow installs from Sumi, then tap Install update again.'
          : 'Confirm the update in Android’s installer.';
        install.disabled = false;
        return;
      }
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
    if (android) {
      $('android-auto-label').hidden = false;
      $('android-update-note').hidden = false;
      automatic.checked = localStorage.getItem(automaticKey) !== 'false';
      automatic.addEventListener('change', () => {
        localStorage.setItem(automaticKey, String(automatic.checked));
        if (automatic.checked) void check(true);
        else automaticOffer = null;
      });
    } else if (!await call('linux_updates_supported')) {
      checkStatus.textContent = 'In-app updates are available for the portable Linux release from GitHub.';
      return;
    }
    checkButton.disabled = false;
    document.addEventListener('close', showPendingOffer, true);
    document.addEventListener('visibilitychange', () => {
      showPendingOffer();
      void check();
    });
    window.setInterval(() => void check(), interval);
    void check();
  } catch (error) {
    checkStatus.textContent = errorMessage(error);
  }
}
