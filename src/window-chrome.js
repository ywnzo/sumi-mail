import { icon } from './icons.js';

export function initWindowChrome(onError) {
  const appWindow = window.__TAURI__?.window?.getCurrentWindow?.();
  const buttons = Array.from(document.querySelectorAll('[data-window-action]'));
  if (!appWindow) return;
  const maximize = buttons.find(button => button.dataset.windowAction === 'toggleMaximize');

  async function reflectMaximize() {
    try {
      const maximized = await appWindow.isMaximized();
      const label = maximized ? 'Restore window' : 'Maximize window';
      maximize.setAttribute('aria-label', label);
      maximize.title = label;
      maximize.innerHTML = icon(maximized ? 'windowRestore' : 'windowMaximize');
    } catch (error) { onError(error); }
  }

  for (const button of buttons) {
    button.disabled = false;
    button.addEventListener('click', async () => {
      try { await appWindow[button.dataset.windowAction](); }
      catch (error) { onError(error); }
    });
  }
  let update;
  window.addEventListener('resize', () => {
    clearTimeout(update);
    update = setTimeout(reflectMaximize, 120);
  });
  void reflectMaximize();
}
