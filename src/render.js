import { cleanMailLabel, renderMailText } from './mail-text.js';
import { icon } from './icons.js';
import { replyAllRecipients } from './reply-recipients.js';
import { canSelectMessage } from './message-selection.js';

export const $ = id => document.getElementById(id);
export const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
export const labels = ['Studio', 'Personal', 'Reading'];
export const folders = [
  ['inbox', 'Inbox', 'inbox'], ['starred', 'Starred', 'star'], ['sent', 'Sent', 'send'],
  ['drafts', 'Drafts', 'draft'], ['archive', 'Archive', 'archive'], ['trash', 'Trash', 'trash'],
];
export const initials = name => String(name || '?').trim().split(/\s+/).slice(0, 2).map(word => [...word][0] || '').join('').toUpperCase();
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const exactDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dayKey = date => date.toDateString();
const dayLabel = (date, sample) => {
  const today = sample && date.getFullYear() === 2026 && date.getMonth() === 2 ? new Date(2026, 2, 18) : new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(date) === dayKey(today)) return 'Today';
  if (dayKey(date) === dayKey(yesterday)) return 'Yesterday';
  return shortDate.format(date);
};

export function iconButton(action, glyph, title, attrs = '') {
  return `<button class="icon-button ${action === 'back' ? 'mobile-reader-control' : ''}" data-action="${action}" title="${escape(title)}" aria-label="${escape(title)}" ${attrs}>${icon(glyph)}</button>`;
}

function labelDot(label) {
  const suffix = labels.includes(label) ? label.toLowerCase() : '';
  return `<span class="label-dot label-${suffix}" aria-hidden="true"></span>`;
}

export function renderNavigation(state) {
  const count = state.messages.filter(message => message.folder === 'inbox' && message.unread).length;
  $('folders').innerHTML = '<p class="nav-heading">Mailboxes</p>' + folders.map(([key, title, glyph]) =>
    `<button class="nav-button" data-action="folder" data-value="${key}" aria-label="${title}" title="${title}" ${key === state.folder ? 'aria-current="page"' : ''}>${icon(glyph)}<span class="sidebar-text">${title}</span>${key === 'inbox' && count ? `<span class="nav-count" title="${count} unread">${count}</span>` : ''}</button>`).join('');
  $('labels').hidden = state.account.id !== 'demo';
  $('labels').innerHTML = '<p class="nav-heading">Labels</p>' + labels.map(label =>
    `<button class="nav-button" data-action="folder" data-value="${label}" aria-label="${label}" title="${label}" ${label === state.folder ? 'aria-current="page"' : ''}>${labelDot(label)}<span class="sidebar-text">${label}</span></button>`).join('');
  $('profile-name').textContent = state.account.name;
  $('profile-email').textContent = state.account.id === 'demo' ? 'Sample mailbox' : state.account.email;
  $('profile-avatar').textContent = initials(state.account.name).slice(0, 2);
}

export function empty(title, detail, glyph = 'inbox') {
  return `<div class="empty">${icon(glyph)}<strong>${escape(title)}</strong><p>${escape(detail)}</p></div>`;
}

function renderSelection(state, messages) {
  const eligible = messages.filter(canSelectMessage);
  const count = eligible.filter(message => state.checked.has(message.id)).length;
  $('message-list').closest('.list-pane').toggleAttribute('data-selecting', state.selecting);
  const mode = $('toggle-selection');
  mode.disabled = (!state.selecting && !eligible.length);
  mode.setAttribute('aria-pressed', String(state.selecting));
  mode.title = state.selecting ? 'Exit message selection' : 'Select messages';
  $('message-filters').hidden = state.selecting;
  $('bulk-actions').hidden = !state.selecting;
  const all = $('bulk-actions').querySelector('[data-action="select-visible"]');
  all.disabled = !eligible.length;
  all.setAttribute('aria-pressed', count === 0 ? 'false' : count === eligible.length ? 'true' : 'mixed');
  $('selection-count').textContent = `${count} selected`;
  for (const [action, folder] of [['bulk-archive', 'archive'], ['bulk-trash', 'trash']]) {
    $('bulk-actions').querySelector(`[data-action="${action}"]`).disabled =
      !eligible.some(message => state.checked.has(message.id) && message.folder !== folder);
  }
}

export function renderList(state, filtered) {
  const searching = state.query.trim().length > 0;
  renderSelection(state, filtered);
  $('mailbox-title').dataset.searching = String(searching);
  $('mailbox-title').textContent = searching ? 'Search results' : folders.find(([key]) => key === state.folder)?.[1] || state.folder;
  $('mail-count').hidden = !filtered.length;
  $('mail-count').textContent = filtered.length;
  for (const key of ['all', 'unread']) {
    document.querySelector(`.filters [data-action="${key === 'unread' ? 'unread-filter' : key}"]`).setAttribute('aria-pressed', (key === 'unread') === state.unread);
  }
  const sort = document.querySelector('[data-action="sort"]');
  sort.title = state.oldest ? 'Show newest first' : 'Show oldest first';
  sort.setAttribute('aria-label', sort.title);
  $('list-footer').textContent = state.account.id ? `${filtered.length} ${filtered.length === 1 ? 'message' : 'messages'}` : '';
  if (!state.account.id) {
    clearMessageRows(`<div class="empty">${icon('inbox')}<strong>Connect a mailbox</strong>
      <button class="button" data-action="add-account">Add an email account</button></div>`);
    return;
  }
  if (!filtered.length && !searching && state.folder === 'inbox' && state.syncing.has(state.account.id)) {
    clearMessageRows(empty('Bringing in your mail', 'Your recent messages will appear here.', 'refresh'));
    $('list-footer').textContent = 'Syncing…';
    return;
  }
  if (filtered.length) {
    renderMessageRows(filtered, state);
  } else {
    clearMessageRows(empty(searching ? 'No matching mail' : state.unread ? 'You’re all caught up' : 'No messages here', searching ? 'Try another sender, subject, or keyword.' : 'Messages will appear here when available.'));
  }
}

const rowViews = new WeakMap();
let renderedRows = new Map();

function clearMessageRows(markup) {
  renderedRows.clear();
  $('message-rows').innerHTML = markup;
}

export function senderKey(address) {
  const trimmed = (address || '').trim();
  const at = trimmed.lastIndexOf('@');
  return at > 0 ? trimmed.slice(0, at + 1) + trimmed.slice(at + 1).replace(/[A-Z]/g, ch => ch.toLowerCase()) : '';
}

export function messageAvatar(message, avatars) {
  if (!avatars || ['sent', 'drafts'].includes(message.folder)) return '';
  const sender = senderKey(message.address);
  const photo = Object.hasOwn(avatars.photos, sender) ? avatars.photos[sender] : '';
  const logo = Object.hasOwn(avatars.logos, message.id) ? avatars.logos[message.id] : '';
  const domain = sender.slice(sender.lastIndexOf('@') + 1);
  const domainLogo = avatars.domains && Object.hasOwn(avatars.domains, domain) ? avatars.domains[domain] : '';
  const source = photo || logo || domainLogo;
  return /^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(source) ? source : '';
}

function messageRowView(message) {
  if (rowViews.has(message)) return rowViews.get(message);
  const date = new Date(message.date);
  const validDate = !Number.isNaN(date.valueOf());
  const outgoing = ['sent', 'drafts'].includes(message.folder);
  const name = outgoing ? cleanMailLabel(message.to || message.cc || message.bcc) || 'No recipient'
    : cleanMailLabel(message.sender) || cleanMailLabel(message.address) || 'Unknown sender';
  const subject = cleanMailLabel(message.subject) || '(No subject)';
  const preview = message.body.trimStart().slice(0, 360).replace(/\s+/g, ' ').trimEnd();
  const view = {
    day: validDate ? dayKey(date) : '',
    date,
    markup: `<div class="message-item"><div class="message-surface"><button class="message-row ${message.unread ? 'unread' : ''}" data-action="open" data-value="${escape(message.id)}" aria-label="${escape(`${message.unread ? 'Unread, ' : ''}${name}, ${subject}`)}">
      <span class="row-text"><span class="row-top"><span class="sender-name">${escape(name)}</span>${message.unread ? '<span class="unread-dot"></span>' : ''}<time class="row-time">${validDate ? escape(time.format(date)) : ''}</time></span>
      <span class="row-subject"><span class="subject-text">${escape(subject)}</span>${message.attachments.length ? `<span data-icon>${icon('paperclip')}</span>` : message.starred ? `<span data-icon>${icon('star')}</span>` : ''}</span>
      <span class="row-preview">${escape(preview)}</span></span></button>
      ${canSelectMessage(message)
        ? `<button type="button" class="avatar message-avatar" data-action="select-avatar" data-value="${escape(message.id)}"
            aria-label="${escape(`Select ${subject}`)}" aria-pressed="false">${escape(initials(name))}</button>`
        : `<span class="avatar message-avatar" aria-hidden="true">${escape(initials(name))}</span>`}</div></div>`,
  };
  rowViews.set(message, view);
  return view;
}

function updateAvatar(entry, source) {
  if (entry.avatar === source) return;
  entry.avatar = source;
  setAvatarImage(entry.node.querySelector('.avatar'), source);
}

function setAvatarImage(avatar, source) {
  const previous = avatar.querySelector('img');
  if (previous?.getAttribute('src') === source) return;
  previous?.remove();
  if (!source) return;
  const photo = document.createElement('img');
  photo.className = 'avatar-photo';
  photo.alt = '';
  photo.width = 72;
  photo.height = 72;
  photo.decoding = 'async';
  photo.loading = 'lazy';
  photo.src = source;
  avatar.append(photo);
}

function renderMessageRows(messages, state) {
  const list = $('message-rows');
  const template = document.createElement('template');
  const next = new Map();
  function add(key, markup, current) {
    let entry = renderedRows.get(key);
    if (!entry || entry.markup !== markup) {
      template.innerHTML = markup;
      entry = { markup, node: template.content.firstElementChild, avatar: '' };
    }
    if (key.startsWith('message:')) {
      entry.row ??= entry.node.querySelector('.message-row');
      entry.avatarButton ??= entry.node.querySelector('button.message-avatar');
      if (current && !entry.row.hasAttribute('aria-current')) entry.row.setAttribute('aria-current', 'true');
      else if (!current && entry.row.hasAttribute('aria-current')) entry.row.removeAttribute('aria-current');
    }
    next.set(key, entry);
    return entry;
  }
  let previousDay;
  for (const message of messages) {
    const view = messageRowView(message);
    if (previousDay !== view.day) {
      const title = view.day ? dayLabel(view.date, message.account === 'demo') : 'Undated';
      add(`day:${message.id}`, `<h2 class="date-group">${escape(title)}</h2>`);
      previousDay = view.day;
    }
    const entry = add(`message:${message.id}`, view.markup, message.id === state.selected);
    const selectable = state.selecting && canSelectMessage(message);
    const pressed = String(state.checked.has(message.id));
    if (selectable) {
      if (entry.row.getAttribute('aria-pressed') !== pressed) entry.row.setAttribute('aria-pressed', pressed);
    } else if (entry.row.hasAttribute('aria-pressed')) entry.row.removeAttribute('aria-pressed');
    if (entry.avatarButton && entry.avatarButton.getAttribute('aria-pressed') !== pressed) {
      entry.avatarButton.setAttribute('aria-pressed', pressed);
    }
    const disabled = state.selecting && !selectable;
    if (entry.row.disabled !== disabled) entry.row.disabled = disabled;
    updateAvatar(entry, messageAvatar(message, state.avatars));
  }
  const retained = new Set(Array.from(next.values(), entry => entry.node));
  for (const node of Array.from(list.children)) {
    if (!retained.has(node)) node.remove();
  }
  let position = list.firstElementChild;
  for (const { node } of next.values()) {
    if (node !== position) list.insertBefore(node, position);
    position = node.nextElementSibling;
  }
  renderedRows = next;
}

export function renderReaderAvatar(message, avatars) {
  const avatar = $('letter-avatar');
  if (avatar && message) setAvatarImage(avatar, messageAvatar(message, avatars));
}

const sizeLabel = size => size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`;

export function renderReader(message, index, length, replaceBody = true, accountAddress = '') {
  if (!message) {
    $('reader-toolbar').innerHTML = iconButton('back', 'left', 'Back to messages');
    if (replaceBody) $('reader-content').innerHTML = empty('Select a message', 'Choose a message to open it here.', 'mail');
    return;
  }
  const localDraft = message.folder === 'drafts' && !message.id.includes(':');
  const somethingToRestore = ['trash', 'archive'].includes(message.folder);
  const replyAll = !localDraft && replyAllRecipients(message, accountAddress);
  const responseActions = localDraft ? iconButton('edit', 'compose', 'Edit draft') : [
    iconButton('reply', 'reply', 'Reply'),
    replyAll ? iconButton('reply-all', 'replyAll', 'Reply all') : '',
    iconButton('forward', 'forward', 'Forward'),
  ].join('');
  $('reader-toolbar').innerHTML = `<div class="tool-group">
    ${iconButton('back', 'left', 'Back to messages')}
    ${responseActions}
    <span class="tool-separator"></span>
    ${localDraft ? '' : somethingToRestore ? iconButton('inbox', 'restore', 'Move to inbox') : iconButton('archive', 'archive', 'Archive')}
    ${localDraft ? iconButton('discard', 'trash', 'Discard draft') : message.folder === 'trash' ? '' : iconButton('trash', 'trash', 'Move to trash')}
    ${iconButton(message.unread ? 'read' : 'unread', message.unread ? 'mail' : 'unread', message.unread ? 'Mark as read' : 'Mark as unread')}
    <span class="tool-separator"></span>
    ${iconButton('star', 'star', message.starred ? 'Remove star' : 'Star message', `aria-pressed="${message.starred}"`)}
  </div><div class="tool-group">
    ${iconButton('previous', 'up', 'Previous message', index < 1 ? 'disabled' : '')}
    ${iconButton('next', 'down', 'Next message', index < 0 || index + 1 >= length ? 'disabled' : '')}
  </div>`;
  if (!replaceBody) return;
  const name = cleanMailLabel(message.sender) || cleanMailLabel(message.address) || 'Unknown sender';
  const date = new Date(message.date);
  const subject = cleanMailLabel(message.subject) || '(No subject)';
  const garden = message.account === 'demo' && message.id === 'garden';
  const attachmentCards = message.attachments.map((file, i) => `<div class="attachment-card">
    ${garden ? '<button class="image-trigger" data-action="preview" aria-label="Preview Kyoto courtyard photograph"><img src="assets/courtyard.jpg" alt="Mossy stepping stones in a Kyoto courtyard after rain" width="1100" height="733"></button>' : ''}
    <div class="attachment-info"><span data-icon>${icon('paperclip')}</span><span><strong>${escape(file.name)}</strong><small>${sizeLabel(file.size)}</small></span>
    <button class="attachment-open" type="button" data-action="open-attachment" data-value="${i}" aria-label="Open ${escape(file.name)}">Open</button>
    ${iconButton('download', 'download', `Download ${file.name}`, `data-value="${i}"`)}</div></div>`).join('');
  $('reader-content').innerHTML = `<article class="letter">
    <header class="letter-header">
      <div class="letter-topline">
        <h2 class="letter-title" tabindex="-1">${escape(subject)}</h2>
        <time class="letter-date" datetime="${escape(message.date)}">${Number.isNaN(date.valueOf()) ? '' : escape(exactDate.format(date))}</time>
        <button id="letter-format-trigger" type="button" class="icon-button letter-more" popovertarget="letter-format" aria-label="Message display options" title="Message display options">${icon('more')}</button>
      </div>
      <div class="letter-meta">
        <div class="letter-sender">
          ${['sent', 'drafts'].includes(message.folder) ? '' : `<span class="avatar letter-avatar" id="letter-avatar" aria-hidden="true">${escape(initials(name))}</span>`}
          <strong>${escape(name)}</strong>
          <small title="${escape(message.address)}">${message.to ? `To ${escape(message.to === 'hana@example.com' ? 'me' : message.to)}` : escape(message.address)}${message.cc ? ` · Cc ${escape(message.cc)}` : ''}${message.bcc && ['sent', 'drafts'].includes(message.folder) ? ` · Bcc ${escape(message.bcc)}` : ''}</small>
          ${message.label ? `<span class="letter-tag">${labelDot(message.label)}${escape(message.label)}</span>` : ''}
        </div>
        <button type="button" class="button show-images" id="load-email-images" hidden>${icon('image')}<span>Show images</span></button>
      </div>
      <p class="image-status" id="email-image-status" role="status"></p>
      <div class="letter-format" id="letter-format" popover aria-label="Message display options">
        <button type="button" data-action="toggle-format" hidden>${icon('text')}<span>Read as plain text</span></button>
        <button type="button" data-action="toggle-original">${icon('text')}<span>View original text</span></button>
        <div class="letter-image-actions" id="letter-image-actions" hidden>
          <button type="button" id="sender-image-preference" hidden>${icon('image')}<span>Always load images from this sender</span></button>
          <p class="image-sender" id="image-preference-address" hidden></p>
        </div>
        <div class="letter-contact-actions" id="letter-contact-actions" hidden>
          <button type="button" data-action="choose-contact-photo">${icon('image')}<span id="choose-photo-label">Choose contact photo</span></button>
          <button type="button" data-action="remove-contact-photo" id="remove-contact-photo" hidden>${icon('trash')}<span>Remove contact photo</span></button>
        </div>
      </div>
    </header>
    <div class="letter-body" id="letter-plain"></div>
    <pre id="letter-original" class="letter-body letter-original" aria-label="Original message text" hidden></pre>
    <div id="letter-rich" class="letter-rich" hidden></div>${attachmentCards}</article>`;
  const plain = $('letter-plain');
  if (plain) renderMailText(plain, message.body?.trim() ? message.body : 'This message has no text body.');
}
