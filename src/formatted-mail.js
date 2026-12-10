import { call, native } from './api.js';
import { hideOrphanedEmailMetadata, prepareEmailStyle, takeInlineStyles } from './email-style.js';
import { needsPlainProjection, visibleEmailText } from './mail-text.js';
import { $ } from './render.js';

const frameStyle = new URL('./mail-frame.css', import.meta.url).href;
const frameSource = `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'self'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${frameStyle}"><title>Formatted email</title>
  </head><body><main id="email-content"></main></body></html>`;

export function openMailLink(href, event, onError) {
  if (!event.isTrusted) return;
  if (native) void call('open_email_link', { url: href }).catch(onError);
  else window.open(href, '_blank', 'noopener,noreferrer');
}

export function createFormattedReader({ shortcut, onError }) {
  let selected;
  let formatted;
  let mode = 'html';
  let frame;
  let resize;
  let plainShown = true;
  let originalShown = false;
  let autoAttempted = false;
  let recoverPlain = false;

  function setTheme(theme) {
    const root = frame?.contentDocument?.documentElement;
    if (root) root.dataset.theme = theme;
  }

  function showPlain() {
    plainShown = true;
    if (recoverPlain && formatted && !frame) showFormatted(true);
    if (recoverPlain && frame?.dataset.ready && !$('letter-rich').hidden) replacePlainFromFrame();
    updateBodyVisibility();
    updateImageControls();
    $('letter-format').querySelector('[data-action="toggle-format"] span').textContent = 'Show formatted message';
  }

  function showFrame() {
    plainShown = false;
    updateBodyVisibility();
    updateImageControls();
    startAutomaticImages();
    $('letter-format').querySelector('[data-action="toggle-format"] span').textContent = 'Read as plain text';
  }

  function updateBodyVisibility() {
    $('letter-original').hidden = !originalShown;
    $('letter-plain').hidden = originalShown || !plainShown;
    const output = $('letter-rich');
    const readingProbe = Boolean(plainShown && recoverPlain && frame && !frame.dataset.ready);
    output.classList.toggle('letter-probe', readingProbe);
    output.inert = readingProbe;
    output.hidden = (plainShown || originalShown) && !readingProbe;
  }

  function replacePlainFromFrame() {
    const source = frame?.contentDocument?.getElementById('email-content');
    const plain = $('letter-plain');
    if (!source || !plain) return;
    const content = visibleEmailText(source, document);
    if (!content.textContent.trim()) return;
    prepareLinks(content);
    plain.classList.add('letter-plain-projected');
    plain.replaceChildren(content);
  }

  function prepareLinks(fragment) {
    for (const link of fragment.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      link.removeAttribute('href');
      if (!/^https?:\/\//i.test(href)) continue;
      link.tabIndex = 0;
      link.setAttribute('role', 'link');
      link.title = href;
      link.addEventListener('click', event => openMailLink(href, event, onError));
      link.addEventListener('keydown', event => { if (event.key === 'Enter') openMailLink(href, event, onError); });
    }
  }

  function prepareImages(fragment) {
    for (const image of fragment.querySelectorAll('img[src]')) {
      image.decoding = 'async';
      const source = image.getAttribute('src');
      if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(source)) continue;
      image.removeAttribute('src');
      const marker = /^cid:mailo-remote-(\d+)$/.exec(source);
      if (marker && formatted.remoteImages?.[Number(marker[1])]) image.dataset.mailoRemote = marker[1];
    }
  }

  function canLoadImages() {
    return !originalShown && !plainShown && Boolean(frame?.dataset.ready && formatted?.remoteImages?.length
      && frame.dataset.imagesLoaded !== 'true');
  }

  function senderImageAction() {
    if (!formatted?.imageSender || !(formatted.remoteImages?.length || formatted.autoLoadImages)) return null;
    return formatted.autoLoadImages ? 'Stop loading images automatically' : 'Always load images from this sender';
  }

  function updateImageControls() {
    const load = $('load-email-images');
    const preference = $('sender-image-preference');
    const address = $('image-preference-address');
    const action = senderImageAction();
    load.hidden = !canLoadImages();
    preference.hidden = !action;
    address.hidden = !action;
    if (action) {
      address.textContent = formatted.imageSender;
      preference.querySelector('span').textContent = action;
    }
    $('letter-image-actions').hidden = !action;
  }

  function startAutomaticImages() {
    if (!formatted?.autoLoadImages || autoAttempted || !canLoadImages()) return;
    autoAttempted = true;
    void loadImages(true);
  }

  async function changeImagePreference() {
    const message = selected;
    const details = formatted;
    const button = $('sender-image-preference');
    if (!message || !details?.imageSender || button.disabled) return;
    const allowed = !details.autoLoadImages;
    button.disabled = true;
    try {
      await call('set_sender_image_preference', { id: message.id, allowed });
      if (message !== selected) return;
      details.autoLoadImages = allowed;
      if (allowed) autoAttempted = false;
      updateImageControls();
      startAutomaticImages();
    } catch (error) {
      onError(error);
    } finally {
      button.disabled = false;
    }
  }

  async function loadImages(automatic = false) {
    const candidate = frame;
    const message = selected;
    const button = $('load-email-images');
    if (!candidate || !message || button.disabled || !canLoadImages()) return;
    const status = $('email-image-status');
    const remote = Array.from(candidate.contentDocument.querySelectorAll('img[data-mailo-remote]:not([src])'));
    const indexes = Array.from(new Set(remote.map(image => image.dataset.mailoRemote)));
    if (!indexes.length) {
      candidate.dataset.imagesLoaded = 'true';
      updateImageControls();
      return;
    }
    button.disabled = true;
    button.querySelector('span').textContent = 'Loading images…';
    status.textContent = '';
    let remaining = indexes.length;
    let loaded = 0;
    async function worker() {
      while (remaining > 0 && candidate === frame && (!automatic || formatted.autoLoadImages)) {
        const index = indexes[--remaining];
        try {
          const data = await call('load_email_image', { id: message.id, index: Number(index) });
          if (candidate !== frame || !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(data)) continue;
          for (const image of remote) if (image.dataset.mailoRemote === index) image.src = data;
          loaded++;
        } catch {
          // A failed image leaves the other images and the message readable.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, indexes.length) }, worker));
    if (candidate !== frame) return;
    const complete = loaded === indexes.length;
    frame.dataset.imagesLoaded = String(complete);
    button.disabled = false;
    const stopped = automatic && !formatted.autoLoadImages;
    button.querySelector('span').textContent = complete || stopped ? 'Show images' : 'Retry images';
    status.textContent = complete || stopped ? '' : loaded ? 'Some images couldn’t load.' : 'Remote images couldn’t load.';
    updateImageControls();
  }

  function showFormatted(plainProbe = false) {
    const output = $('letter-rich');
    if (!output || !formatted) return;
    if (frame) {
      if (!plainProbe) {
        if (frame.dataset.ready) showFrame();
        else { plainShown = false; updateBodyVisibility(); }
      }
      return;
    }
    const candidate = document.createElement('iframe');
    candidate.title = 'Formatted email body';
    candidate.referrerPolicy = 'no-referrer';
    // The same-origin shell is scriptless; email HTML is sanitized separately.
    candidate.setAttribute('sandbox', 'allow-same-origin');
    candidate.height = '1';
    candidate.srcdoc = frameSource;
    frame = candidate;
    if (!plainProbe) plainShown = false;
    candidate.addEventListener('load', () => {
      if (frame !== candidate || !candidate.isConnected) return;
      const doc = candidate.contentDocument;
      const body = doc?.getElementById('email-content');
      if (!body) {
        candidate.remove();
        frame = undefined;
        recoverPlain = false;
        showPlain();
        $('email-image-status').textContent = 'Formatted content couldn’t be displayed.';
        updateImageControls();
        return;
      }
      const template = doc.createElement('template');
      template.innerHTML = formatted.html;
      hideOrphanedEmailMetadata(template.content, formatted.styles, selected?.sender);
      prepareLinks(template.content);
      prepareImages(template.content);
      const inlineStyles = takeInlineStyles(template.content);
      body.replaceChildren(template.content);
      prepareEmailStyle(doc, inlineStyles, formatted);
      doc.addEventListener('keydown', shortcut);
      setTheme(document.documentElement.dataset.theme);
      candidate.dataset.ready = 'true';
      if (!plainShown) showFrame();
      else {
        if (recoverPlain) replacePlainFromFrame();
        updateBodyVisibility();
      }
      const maxHeight = 65_000;
      function fit(actualHeight) {
        if (frame !== candidate || !actualHeight) return;
        const height = Math.ceil(actualHeight) + 1;
        const frameHeight = String(Math.min(maxHeight, height));
        if (frameHeight !== candidate.height) candidate.height = frameHeight;
        doc.documentElement.classList.toggle('long-message', height > maxHeight);
      }
      fit(doc.body.getBoundingClientRect().height);
      let pendingFit;
      resize = new ResizeObserver(([entry]) => {
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        cancelAnimationFrame(pendingFit);
        pendingFit = requestAnimationFrame(() => fit(height));
      });
      resize.observe(doc.body, { box: 'border-box' });
    }, { once: true });
    output.replaceChildren(candidate);
    updateBodyVisibility();
  }

  function select(message) {
    selected = message;
    formatted = undefined;
    plainShown = true;
    originalShown = false;
    autoAttempted = false;
    resize?.disconnect();
    resize = undefined;
    frame = undefined;
    recoverPlain = needsPlainProjection(message?.body ?? '');
    if (!message) return;
    const toolbar = $('letter-format');
    const trigger = $('letter-format-trigger');
    toolbar.addEventListener('beforetoggle', event => {
      if (event.newState !== 'open') return;
      positionOptions(trigger, toolbar);
    });
    $('load-email-images').addEventListener('click', () => void loadImages());
    $('sender-image-preference').addEventListener('click', () => void changeImagePreference());
    void call('get_message_html', { id: message.id }).then(result => {
      if (!result?.html || selected !== message || !toolbar.isConnected) return;
      formatted = result;
      toolbar.querySelector('[data-action="toggle-format"]').hidden = false;
      if (mode === 'html') showFormatted();
      else showPlain();
    }).catch(() => {
      // The decoded plain-text body is already visible.
    });
  }

  function positionOptions(trigger, toolbar) {
    const rect = trigger.getBoundingClientRect();
    toolbar.style.right = `${Math.max(8, innerWidth - rect.right)}px`;
    toolbar.style.top = `${rect.bottom + 5}px`;
  }

  function closeDisplayOptions() {
    const toolbar = $('letter-format');
    if (toolbar.matches(':popover-open')) {
      toolbar.hidePopover();
      $('letter-format-trigger').focus({ preventScroll: true });
    }
  }

  function setOriginal(shown) {
    originalShown = shown;
    $('letter-original').textContent = shown ? selected.body || 'This message has no text body.' : '';
    $('letter-format').querySelector('[data-action="toggle-original"] span').textContent =
      shown ? 'Return to message' : 'View original text';
    updateBodyVisibility();
    updateImageControls();
  }

  function toggleOriginal() {
    if (!selected) return;
    closeDisplayOptions();
    setOriginal(!originalShown);
    if (!originalShown) startAutomaticImages();
  }

  function toggle() {
    if (!formatted) return;
    closeDisplayOptions();
    if (originalShown) setOriginal(false);
    if (plainShown) showFormatted();
    else showPlain();
  }
  function setMode(next) {
    mode = next;
    if (!formatted) return;
    if (mode === 'html') showFormatted();
    else showPlain();
  }
  return {
    select, toggle, toggleOriginal, setMode, setTheme, loadImages, canLoadImages, senderImageAction, changeImagePreference,
    isAvailable: () => Boolean(formatted),
    isPlain: () => plainShown,
  };
}
