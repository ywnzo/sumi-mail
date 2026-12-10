import { icon } from './icons.js';
import { replyAllRecipients } from './reply-recipients.js';

export function messageMenu(message, accountAddress) {
  if (message.folder === 'drafts' && !message.id.includes(':')) {
    return [[['edit', 'compose', 'Edit draft']], [['discard', 'trash', 'Discard draft']]];
  }
  const response = [
    ['open', 'mail', 'Open message'],
    ...(message.folder !== 'drafts' ? [['select-message', 'selectMessages', 'Select message']] : []),
    ['reply', 'reply', 'Reply'],
    ...(replyAllRecipients(message, accountAddress) ? [['reply-all', 'replyAll', 'Reply all']] : []),
    ['forward', 'forward', 'Forward'],
  ];
  const organize = [
    message.unread ? ['read', 'mail', 'Mark as read'] : ['unread', 'unread', 'Mark as unread'],
    ['star', 'star', message.starred ? 'Remove star' : 'Star message'],
    ['archive', 'trash'].includes(message.folder)
      ? ['inbox', 'restore', 'Move to inbox'] : ['archive', 'archive', 'Archive'],
  ];
  const copy = message.address ? [['copy-sender', 'copy', 'Copy sender address']] : [];
  const move = message.folder === 'trash' ? [] : [['trash', 'trash', 'Move to trash']];
  return [response, organize, copy, move].filter(group => group.length);
}

export function initMessageMenu({ menu, findTarget, execute }) {
  let target;
  const scrollTargets = [$('message-list'), $('reader-scroll')].filter(Boolean);
  const closeOnScroll = () => close();

  function open(event, keyboard) {
    const next = findTarget(event.target);
    if (!next) return;
    event.preventDefault();
    target = next;
    menu.innerHTML = messageMenu(next.message, next.accountAddress).map(group => group
      .map(([action, glyph, label]) => `<button type="button" role="menuitem" tabindex="-1" data-mail-action="${action}">${icon(glyph)}<span>${label}</span></button>`)
      .join('')).join('<div class="message-menu-separator" role="separator"></div>');
    if (!menu.matches(':popover-open')) menu.showPopover();
    for (const element of scrollTargets) element.addEventListener('scroll', closeOnScroll, { passive: true });
    const rect = next.anchor.getBoundingClientRect();
    const x = keyboard ? rect.left + 14 : event.clientX;
    const y = keyboard ? rect.bottom : event.clientY;
    const margin = 8;
    const left = Math.max(margin, x + menu.offsetWidth > innerWidth - margin ? x - menu.offsetWidth : x);
    const top = Math.max(margin, y + menu.offsetHeight > innerHeight - margin ? y - menu.offsetHeight : y);
    menu.style.left = `${Math.min(left, innerWidth - menu.offsetWidth - margin)}px`;
    menu.style.top = `${Math.min(top, innerHeight - menu.offsetHeight - margin)}px`;
    menu.querySelector('button').focus({ preventScroll: true });
  }

  function close(restoreFocus = false) {
    const anchor = target?.anchor;
    if (menu.matches(':popover-open')) menu.hidePopover();
    target = undefined;
    for (const element of scrollTargets) element.removeEventListener('scroll', closeOnScroll);
    if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
  }

  document.addEventListener('contextmenu', event => {
    if (event.target.closest('a, input, textarea, select, [contenteditable]')) return;
    open(event, !event.clientX && !event.clientY);
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
    open(event, true);
  });
  menu.addEventListener('click', event => {
    const button = event.target.closest('[data-mail-action]');
    if (!button || !target) return;
    const { message } = target;
    close(true);
    execute(button.dataset.mailAction, message);
  });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      close(true);
      if (event.key === 'Escape') event.preventDefault();
      return;
    }
    const items = Array.from(menu.querySelectorAll('button'));
    const index = items.indexOf(document.activeElement);
    const next = { ArrowDown: (index + 1) % items.length, ArrowUp: (index + items.length - 1) % items.length, Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  });
  menu.addEventListener('toggle', event => {
    if (event.newState === 'closed' && !menu.matches(':popover-open')) close();
  });
  window.addEventListener('resize', () => close());
  return close;
}

const $ = id => document.getElementById(id);
