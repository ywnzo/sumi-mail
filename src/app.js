import { createPlugins } from './plugins.js';
import { cleanMailLabel } from './mail-text.js';
import { android, call, native } from './api.js';
import { createLauncher } from './launcher.js';
import { createCalendar } from './calendar.js';
import { initUpdater, linuxUpdaterPlatform } from './updater.js';
import { createSettingsNavigation } from './settings-navigation.js';
import { createContactBook } from './contacts.js';
import { initRecipientSuggestions } from './recipient-suggestions.js';
import { sameReaderContent } from './reader-content.js';
import { initWindowChrome } from './window-chrome.js';
import { createFormattedReader, openMailLink } from './formatted-mail.js';
import { createAccountSetup } from './onboarding.js';
import { icon } from './icons.js';
import { replyAllRecipients } from './reply-recipients.js';
import { createRichEditor } from './rich-editor.js';
import { initMessageMenu } from './message-menu.js';
import { canSelectMessage, selectionRange, moveSelection } from './message-selection.js';
import { reconcileMessageMove, swipeActionFor, swipeChoices } from './message-operations.js';
import { initMessageSwipe } from './message-swipe.js';
import { createMailAssistant, initAssistantSettings, initComposerAssistant } from './assistant.js';
import { $, escape, folders, labels, iconButton, renderNavigation, renderList, renderReader, renderReaderAvatar, senderKey } from './render.js';

const demo = { id: 'demo', name: 'Hana Mori', email: 'hana@example.com' };
const disconnected = { id: '', name: 'No account connected', email: '' };
const state = {
  account: demo, accounts: [], sampleAvailable: true, messages: [], avatars: null, folder: 'inbox', unread: false,
  query: '', oldest: false, selected: 'garden', syncing: new Set(),
  selecting: false, checked: new Set(),
};
const pendingMoves = new Set();
const pendingFlags = new Map();
let mailboxRequest = 0;
const workspace = $('workspace');
const composer = $('composer');
const composeForm = $('compose-form');
const richEditor = createRichEditor($('compose-body'), $('compose-format'), $('compose-link'));
let currentDraft;
let composeBusy = false;
initRecipientSuggestions(composeForm, () => currentDraft?.account);
const contactBook = createContactBook({ confirm: confirmAction, errorMessage });
const calendar = createCalendar({ confirm: confirmAction, errorMessage, onStateChange: () => syncScheduleChrome() });
const linuxUpdater = native && !android && linuxUpdaterPlatform(navigator.userAgent);
if (!linuxUpdater && !(native && android)) {
  $('settings-tab-updates').remove();
  $('settings-updates').remove();
}
const settingsNavigation = createSettingsNavigation($('settings'));
let toastTimer;
let lastRendered = null;
let lastContent;
let avatarRequest = 0;
let photoTarget;
let selectionAnchor;
let rangeBase;
const narrowNav = matchMedia('(max-width: 790px)');

document.querySelectorAll('[data-icon]').forEach(element => { element.innerHTML = icon(element.dataset.icon); });
if (android) {
  document.documentElement.dataset.platform = 'android';
  document.querySelectorAll('option[value="google"], #ai-provider option:not([value="openai"])')
    .forEach(option => option.remove());
} else initWindowChrome(error => showToast(errorMessage(error)));

const loadAssistantSettings = initAssistantSettings();
const resetComposerAssistant = initComposerAssistant({
  current: () => composer.open ? currentDraft?.id : null,
  insert: draft => {
    if (!composeForm.elements.subject.value.trim()) composeForm.elements.subject.value = draft.subject;
    richEditor.insertText(draft.body);
  },
});
const mailAssistant = createMailAssistant({
  context: () => ({ account: state.account.id, selected: state.selected, messages: state.messages }),
  openDraft: async draft => {
    if (!state.account.id) throw new Error('Open a mailbox before reviewing the draft.');
    if (composer.open) throw new Error('Save or close the current draft first.');
    await openComposer('compose', null, draft);
  },
  confirm: confirmAction,
  reload,
});

const closeMessageMenu = initMessageMenu({
  menu: $('message-menu'),
  findTarget: element => {
    const row = element.closest('.message-item')?.querySelector('.message-row');
    const reader = element.closest('.letter-header, #reader-toolbar');
    const id = row?.dataset.value || (reader ? state.selected : null);
    const message = visibleMessages().find(item => item.id === id);
    if (!message) return null;
    const anchor = row || element.closest('button:not([disabled])') || document.querySelector('.letter-title');
    return anchor ? { message, anchor, accountAddress: state.account.email } : null;
  },
  execute: (action, message) => {
    if (message.account !== state.account.id) return;
    const latest = visibleMessages().find(item => item.id === message.id);
    if (!latest) return;
    void handleAction(action, latest.id, latest).catch(error => showToast(errorMessage(error)));
  },
});

const history = new Map();
const retainedMail = new Set();
let searchTimer;
let searchVersion = 0;
let cachedSearch;
const historyButton = $('older-mail');
const historyObserver = new IntersectionObserver(entries => {
  if (entries.some(entry => entry.isIntersecting)) void loadOlder(false);
}, { root: $('message-list'), rootMargin: '0px 0px 280px 0px' });
historyObserver.observe(historyButton);
historyButton.addEventListener('click', () => void loadOlder(true));

function historyKey() {
  const { id } = state.account;
  if (!native || !id || id === 'demo' || state.query.trim() || state.unread
      || !['inbox', 'sent', 'drafts', 'archive', 'trash'].includes(state.folder)) return null;
  return id + ':' + state.folder;
}

function renderHistory() {
  const key = historyKey();
  const status = history.get(key);
  historyButton.hidden = !key || status === 'end' || state.syncing.has(state.account.id);
  historyButton.disabled = status === 'loading';
  historyButton.textContent = status === 'loading' ? 'Loading older messages…'
    : status === 'error' ? 'Retry loading older messages' : 'Load older messages';
}

async function loadOlder(manual) {
  const key = historyKey();
  const { account: { id: account }, folder } = state;
  const status = history.get(key);
  if (!key || status === 'end' || status === 'loading' || state.syncing.has(account)
      || (!manual && (status === 'error' || state.oldest || !state.messages.some(message => message.folder === folder)))) return;
  history.set(key, 'loading');
  renderHistory();
  try {
    const currentRows = visibleMessages();
    const before = (state.oldest ? currentRows[0] : currentRows.at(-1))?.id;
    const { messages, more } = await call('load_older_mail', { account, folder, before });
    if (state.account.id === account) {
      const known = new Set(state.messages.map(message => message.id));
      for (const message of messages) retainedMail.add(message.id);
      state.messages.push(...messages.filter(message => !known.has(message.id)));
      render();
    }
    history.set(key, more ? 'ready' : 'end');
    // Reobserve only when a new page exists, so short viewports can fill naturally.
    if (more && messages.length && historyKey() === key) {
      historyObserver.unobserve(historyButton);
      historyObserver.observe(historyButton);
    }
  } catch (error) {
    history.set(key, 'error');
    if (historyKey() === key) showToast(errorMessage(error));
  } finally {
    renderHistory();
  }
}

function availableAccounts() {
  return state.sampleAvailable ? [demo, ...state.accounts] : state.accounts;
}

const messageDates = new WeakMap();
function messageDate(message) {
  if (!messageDates.has(message)) messageDates.set(message, Date.parse(message.date));
  return messageDates.get(message);
}

function visibleMessages() {
  const query = state.query.trim().toLocaleLowerCase();
  const source = query && cachedSearch?.query === query ? cachedSearch.messages : state.messages;
  return source.filter(message => !pendingMoves.has(message.id)).map(message => {
    const flags = pendingFlags.get(message.id);
    return flags ? { ...message, ...flags } : message;
  }).filter(message => {
    if (state.unread && !message.unread) return false;
    if (query && cachedSearch?.query === query) return true;
    if (query) return [message.sender, message.address, message.to, message.subject, message.body]
      .some(value => value.toLocaleLowerCase().includes(query));
    if (state.folder === 'starred') return message.starred && message.folder !== 'trash';
    return message.folder === state.folder || message.label === state.folder && message.folder === 'inbox';
  }).sort((a, b) => ((messageDate(a) - messageDate(b)) || ((a.id > b.id) - (a.id < b.id))) * (state.oldest ? 1 : -1));
}

function clearSelection() {
  state.selecting = false;
  state.checked.clear();
  selectionAnchor = undefined;
  rangeBase = undefined;
}

function selectMessage(id, range = false, force = false) {
  const list = visibleMessages();
  const target = list.find(message => message.id === id);
  if (!target || !canSelectMessage(target)) return;
  state.selecting = true;
  if (range) {
    rangeBase ??= new Set(state.checked);
    state.checked = new Set(rangeBase);
    for (const message of selectionRange(list, selectionAnchor || state.selected, id)) {
      state.checked.add(message.id);
    }
  } else {
    selectionAnchor = id;
    rangeBase = undefined;
    if (!force && state.checked.has(id)) state.checked.delete(id);
    else state.checked.add(id);
  }
  renderList(state, list);
}

function selectVisible(toggle = true) {
  const list = visibleMessages();
  const ids = list.filter(canSelectMessage).map(message => message.id);
  const allSelected = ids.every(id => state.checked.has(id));
  state.checked = toggle && allSelected ? new Set() : new Set(ids);
  selectionAnchor = ids[0];
  rangeBase = undefined;
  renderList(state, list);
}

async function moveChecked(operation) {
  const selection = moveSelection(visibleMessages(), state.checked, operation);
  const account = state.account.id;
  if (!selection.length) return;
  if (selection.length > 350) {
    showToast('Select up to 350 messages to move.');
    return;
  }
  if (operation === 'trash') {
    const title = selection.length === 1 ? 'Move 1 message to Trash?' : `Move ${selection.length} messages to Trash?`;
    if (!await confirmAction(title, 'You can move these messages back out of Trash.', 'Move to Trash')) return;
  }
  if (state.account.id !== account || !state.selecting || selection.some(entry => !state.checked.has(entry.id))) return;
  const selectedIds = new Set(selection.map(entry => entry.id));
  const messages = visibleMessages().filter(message => selectedIds.has(message.id));
  for (const id of selectedIds) state.checked.delete(id);
  if (!state.checked.size) clearSelection();
  const destination = operation === 'trash' ? 'Trash' : 'Archive';
  return removeFromList(messages, () => call('move_selected_messages', { account, selection, operation }),
    count => `Moved ${count} ${count === 1 ? 'message' : 'messages'} to ${destination}.`);
}

async function removeFromList(messages, execute, successNotice) {
  if (!messages.length || messages.some(message => pendingMoves.has(message.id))) return;
  const account = messages[0].account;
  if (state.account.id !== account) return;
  const search = cachedSearch?.query;
  const cachedIds = new Set(state.messages.map(message => message.id));
  const listSources = messages.filter(message => cachedIds.has(message.id));
  const searchSources = search ? messages.filter(message => cachedSearch.messages.some(item => item.id === message.id)) : [];
  const selected = state.selected;
  if (messages.some(message => message.id === selected)) workspace.classList.remove('reading');
  for (const { id } of messages) pendingMoves.add(id);
  render();
  if (!state.selecting && (document.activeElement === document.body || $('bulk-actions').contains(document.activeElement))) {
    const toggle = $('toggle-selection');
    (toggle.disabled ? $('search') : toggle).focus({ preventScroll: true });
  }
  let moved = [];
  let warning;
  try {
    ({ moved, warning } = await execute());
  } catch (error) {
    warning = errorMessage(error);
  }
  for (const { id } of messages) pendingMoves.delete(id);
  if (state.account.id === account) {
    ++mailboxRequest;
    state.messages = reconcileMessageMove(state.messages, messages, moved);
    if (warning) state.messages = reconcileMessageMove(state.messages, listSources, moved, true);
    if (cachedSearch) {
      cachedSearch.messages = reconcileMessageMove(cachedSearch.messages, messages, moved);
      if (warning && cachedSearch.query === search) {
        cachedSearch.messages = reconcileMessageMove(cachedSearch.messages, searchSources, moved, true);
      }
    }
    render();
    if (moved.length) void reload().catch(error => showToast(errorMessage(error)));
    else if (!cachedSearch && state.query.trim()) queueCachedSearch();
  }
  const notice = [moved.length ? successNotice(moved.length) : '', warning].filter(Boolean).join(' ');
  if (notice) showToast(notice);
}

function render() {
  const list = visibleMessages();
  if (state.checked.size) {
    const eligible = new Set(list.filter(canSelectMessage).map(message => message.id));
    for (const id of state.checked) {
      if (!eligible.has(id)) {
        state.checked.delete(id);
        rangeBase?.delete(id);
      }
    }
  }
  const index = list.findIndex(message => message.id === state.selected);
  const message = list[index];
  const focus = document.activeElement?.closest('button[data-action]');
  const action = focus?.dataset.action;
  const value = focus?.dataset.value;
  renderNavigation(state);
  renderList(state, list);
  renderHistory();
  const contentChanged = !sameReaderContent(lastContent, message ?? null);
  renderReader(message, index, list.length, contentChanged, state.account.email);
  if (contentChanged) {
    lastContent = message ?? null;
    formattedReader.select(message);
  }
  renderReaderAvatar(message, state.avatars);
  renderContactActions(message);
  const syncButton = document.querySelector('[data-action="sync"]');
  const syncing = state.syncing.has(state.account.id);
  syncButton.disabled = !state.account.id || syncing;
  syncButton.setAttribute('aria-busy', String(syncing));
  syncButton.title = syncing ? 'Refreshing mail…' : 'Refresh mail';
  syncButton.setAttribute('aria-label', syncButton.title);
  if (lastRendered !== message?.id) $('reader-scroll').scrollTop = 0;
  lastRendered = message?.id;
  if (focus && !focus.isConnected) {
    Array.from(document.querySelectorAll('button[data-action]')).find(button =>
      button.dataset.action === action && button.dataset.value === value && !button.disabled)
      ?.focus({ preventScroll: true });
  }
}

function renderContactActions(message) {
  const section = $('letter-contact-actions');
  if (!section) return;
  const sender = senderKey(message?.address);
  const available = native && Boolean(sender) && message.account !== 'demo'
    && !['sent', 'drafts'].includes(message.folder);
  section.hidden = !available;
  if (!available) return;
  const hasPhoto = Boolean(state.avatars && Object.hasOwn(state.avatars.photos, sender));
  $('choose-photo-label').textContent = hasPhoto ? 'Change contact photo' : 'Choose contact photo';
  $('remove-contact-photo').hidden = !hasPhoto;
}

async function reloadAvatars(account) {
  if (!native || !account || account === 'demo') return;
  const request = ++avatarRequest;
  const avatars = await call('list_avatars', { account });
  if (state.account.id !== account || request !== avatarRequest) return;
  state.avatars = avatars;
  renderLogoStatus();
  renderList(state, visibleMessages());
  renderReaderAvatar(lastContent, avatars);
  renderContactActions(lastContent);
}

async function saveContactPhoto(message, content) {
  await call('set_contact_photo', { id: message.id, content });
  if (state.account.id === message.account) await reloadAvatars(message.account);
}

for (const container of [$('message-list'), $('reader-content')]) {
  container.addEventListener('error', event => {
    if (event.target.classList?.contains('avatar-photo')) event.target.remove();
  }, true);
}

$('contact-photo-file').addEventListener('change', async event => {
  const target = photoTarget;
  const file = event.target.files[0];
  event.target.value = '';
  photoTarget = undefined;
  if (!file || !target) return;
  if (file.size > 5 * 1024 * 1024) return showToast('Choose a contact photo under 5 MB.');
  try {
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result).split(',')[1]));
      reader.addEventListener('error', () => reject(new Error('Couldn’t read this photo.')));
      reader.readAsDataURL(file);
    });
    await saveContactPhoto(target, content);
    showToast('Contact photo saved.');
  } catch (error) {
    showToast(errorMessage(error));
  }
});

async function reload() {
  const account = state.account.id;
  const request = ++mailboxRequest;
  const messages = account ? await call('list_messages', { account, retained: [...retainedMail] }) : [];
  if (request === mailboxRequest && state.account.id === account) {
    state.messages = messages;
    if (state.query.trim()) queueCachedSearch();
    render();
    void reloadAvatars(account).catch(() => {});
  }
}

async function switchAccount(id, syncAfter = true) {
  const accounts = availableAccounts();
  const account = accounts.find(item => item.id === id) || accounts[0] || disconnected;
  if (state.account.id !== account.id) {
    mailAssistant.reset();
    closeMessageMenu();
    plugins.close();
  }
  clearSelection();
  state.account = account;
  loadedDomainLogoPreferences = undefined;
  $('logo-hint').hidden = true;
  void loadDomainLogoSettings();
  plugins.accountChanged();
  state.messages = [];
  retainedMail.clear();
  history.clear();
  searchVersion++;
  cachedSearch = undefined;
  state.avatars = null;
  avatarRequest++;
  state.folder = 'inbox';
  state.unread = false;
  state.query = '';
  $('search').value = '';
  state.selected = account.id === 'demo' ? 'garden' : null;
  localStorage.setItem('mailo.account', account.id);
  toggleNav(false);
  workspace.classList.remove('reading');
  await reload();
  if (account.id && account.id !== 'demo' && syncAfter) void sync(false);
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

function errorMessage(error) {
  return typeof error === 'string' ? error : error?.message || 'Something went wrong.';
}

async function sync(manual) {
  const account = state.account.id;
  if (!account || state.syncing.has(account)) return;
  if (account === 'demo') {
    if (manual) showToast('Sample mailbox is up to date.');
    return;
  }
  state.syncing.add(account);
  render();
  try {
    await call('sync_account', { account });
    if (state.account.id === account) {
      await reload();
      if (manual) showToast('Mailbox is up to date.');
    }
  } catch (error) {
    if (state.account.id === account) {
      await reload().catch(() => {});
      showToast(errorMessage(error));
    }
  } finally {
    state.syncing.delete(account);
    if (state.account.id === account) render();
  }
}

function toggleNav(open) {
  workspace.classList.toggle('nav-open', open);
  const expanded = narrowNav.matches ? open : workspace.dataset.sidebar === 'expanded';
  const action = narrowNav.matches
    ? (open ? 'Close sidebar' : 'Show sidebar')
    : (expanded ? 'Collapse sidebar' : 'Expand sidebar');
  const toggle = document.querySelector('.sidebar-toggle');
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-label', action);
  toggle.title = action;
}

async function openMessage(id, fromList = false) {
  const message = visibleMessages().find(item => item.id === id);
  if (!message) return;
  state.selected = id;
  workspace.classList.add('reading');
  render();
  if (fromList && matchMedia('(max-width: 560px)').matches) {
    document.querySelector('.letter-title')?.focus({ preventScroll: true });
  }
  if (message.unread && !state.unread) {
    await changeMessage(message, 'read').catch(error => {
      if (state.account.id === message.account) showToast(errorMessage(error));
    });
  }
}

function step(offset) {
  const list = visibleMessages();
  const index = list.findIndex(message => message.id === state.selected);
  const message = list[index < 0 ? 0 : index + offset];
  if (message) return openMessage(message.id);
}

async function changeMessage(message, action) {
  if (!message || pendingMoves.has(message.id)) return;
  const notices = { archive: 'Message archived.', trash: 'Message moved to Trash.', inbox: 'Message moved to Inbox.' };
  if (Object.hasOwn(notices, action)) {
    if (message.folder === action) return;
    return removeFromList([message], async () => {
      await call('update_message', { id: message.id, action });
      return { moved: [message.id] };
    }, () => notices[action]);
  }
  const field = action === 'star' ? 'starred' : 'unread';
  const optimistic = pendingFlags.get(message.id) ?? {};
  if (Object.hasOwn(optimistic, field)) return;
  optimistic[field] = action === 'star' ? !message.starred : action === 'unread';
  pendingFlags.set(message.id, optimistic);
  render();
  try {
    const flags = await call('update_message', { id: message.id, action });
    if (state.account.id === message.account && flags) {
      ++mailboxRequest;
      ++searchVersion;
      const apply = item => item.id === flags.id ? { ...item, [field]: flags[field] } : item;
      state.messages = state.messages.map(apply);
      if (cachedSearch) cachedSearch.messages = cachedSearch.messages.map(apply);
      if (state.query.trim()) queueCachedSearch();
    }
  } finally {
    delete optimistic[field];
    if (!Object.keys(optimistic).length) pendingFlags.delete(message.id);
    if (state.account.id === message.account) render();
  }
}

function draftValues() {
  const fields = Object.fromEntries(new FormData(composeForm));
  return { ...currentDraft, to: fields.to.trim(), cc: fields.cc.trim(), bcc: fields.bcc.trim(), subject: fields.subject, ...richEditor.value() };
}

function showFiles() {
  $('compose-attachments').innerHTML = currentDraft.files.map((file, index) =>
    `<button class="button" type="button" data-action="remove-file" data-value="${index}" aria-label="Remove ${escape(file.name)}">${escape(file.name)} ${icon('close')}</button>`).join('');
}

function setExtraRecipientsVisible(visible) {
  $('compose-cc-row').hidden = !visible;
  $('compose-bcc-row').hidden = !visible;
  const toggle = $('compose-cc-toggle');
  toggle.setAttribute('aria-expanded', String(visible));
  toggle.textContent = visible ? 'Hide Cc / Bcc' : 'Cc / Bcc';
}

$('compose-cc-toggle').addEventListener('click', () => {
  const next = $('compose-cc-row').hidden;
  setExtraRecipientsVisible(next);
  if (next) $('compose-cc').focus();
});

async function openComposer(action, message, suggestion) {
  if (!state.account.id) return accountSetup.open();
  if (composer.open || (!message && action !== 'compose')) return;
  const replying = action === 'reply' || action === 'reply-all';
  const all = action === 'reply-all' ? replyAllRecipients(message, state.account.email) : null;
  if (action === 'reply-all' && !all) return;
  currentDraft = { id: crypto.randomUUID(), account: state.account.id, to: '', cc: '', bcc: '', subject: '', body: '', html: '', inReplyTo: '', files: [] };
  if (action === 'edit' && message) currentDraft = await call('get_draft', { id: message.id });
  if (suggestion) {
    currentDraft.to = suggestion.to;
    currentDraft.subject = suggestion.subject;
    currentDraft.body = suggestion.body;
  }
  if (replying) {
    currentDraft.to = all?.to || message.replyTo || message.address;
    currentDraft.cc = all?.cc || '';
    currentDraft.subject = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`;
    currentDraft.inReplyTo = message.messageId || '';
  }
  if (action === 'forward' && message) {
    currentDraft.subject = /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`;
    currentDraft.body = `\n\n---------- Forwarded message ----------\nFrom: ${message.sender} <${message.address}>\nSubject: ${message.subject}\n\n${message.body}`;
  }
  $('compose-title').textContent = { reply: 'Reply', 'reply-all': 'Reply all', forward: 'Forward', edit: 'Edit draft' }[action] || 'New message';
  $('compose-status').textContent = state.account.id === 'demo' ? 'Sample mailbox · Messages are saved locally.' : '';
  ['to', 'cc', 'bcc', 'subject'].forEach(field => { composeForm.elements[field].value = currentDraft[field] || ''; });
  setExtraRecipientsVisible(Boolean(currentDraft.cc || currentDraft.bcc));
  richEditor.load(currentDraft.body, currentDraft.html);
  resetComposerAssistant();
  showFiles();
  composer.showModal();
  if (replying || action === 'forward') richEditor.focus(true);
}

function lockComposer(locked) {
  composeBusy = locked;
  composeForm.querySelectorAll('input, select, textarea, button').forEach(element => { element.disabled = locked; });
  richEditor.setLocked(locked);
}

async function finishCompose(send) {
  if (composeBusy || !currentDraft) return;
  const draft = draftValues();
  if (!send && !draft.to && !draft.cc && !draft.bcc && !draft.subject && !draft.body && !draft.files.length) {
    composer.close();
    return;
  }
  if (send && !draft.to && !draft.cc && !draft.bcc) {
    $('compose-status').textContent = 'Enter at least one recipient.';
    composeForm.elements.to.focus();
    return;
  }
  lockComposer(true);
  try {
    const note = await call(send ? 'send_message' : 'save_draft', { draft });
    composer.close();
    if (send && state.account.id === 'demo') showToast(note || 'Sample message saved to Sent.');
    else showToast(note || (send ? 'Message sent.' : 'Draft saved.'));
    await reload();
  } catch (error) {
    $('compose-status').textContent = errorMessage(error);
  } finally {
    lockComposer(false);
  }
}

composeForm.addEventListener('submit', event => { event.preventDefault(); void finishCompose(true); });
composer.addEventListener('cancel', event => { event.preventDefault(); void finishCompose(false); });
window.__TAURI__?.event?.listen?.('sumi-tray-quit', async () => {
  if (composer.open) await finishCompose(false);
  if (!composer.open) await call('quit_sumi');
}).catch(error => showToast(errorMessage(error)));
$('file-input').addEventListener('change', async event => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (!files.length || composeBusy) return;
  const bytes = files.reduce((total, file) => total + file.size, 0) + currentDraft.files.reduce((total, file) => total + file.content.length * .75, 0);
  if (bytes > 10 * 1024 * 1024 || files.length + currentDraft.files.length > 12) {
    $('compose-status').textContent = 'Choose up to 12 attachments totaling 10 MB or less.';
    return;
  }
  lockComposer(true);
  try {
    const encoded = await Promise.all(files.map(file => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve({ name: file.name, content: String(reader.result).split(',')[1] }));
      reader.addEventListener('error', () => reject(new Error('Couldn’t read this file.')));
      reader.readAsDataURL(file);
    })));
    currentDraft.files.push(...encoded);
    showFiles();
  } catch (error) {
    $('compose-status').textContent = errorMessage(error);
  } finally {
    lockComposer(false);
  }
});

function renderAccounts() {
  $('settings-calendar').hidden = !state.account.id || state.account.id === demo.id;
  $('accounts').innerHTML = availableAccounts().map(account => `<div class="account-row">
    <span><strong>${escape(account.name)}</strong><small>${escape(account.id === 'demo' ? 'Sample mailbox' : account.email)}</small></span>
    <button class="button" data-action="use-account" data-value="${escape(account.id)}" aria-pressed="${state.account.id === account.id}">${state.account.id === account.id ? 'Active' : 'Open'}</button>
    ${account.id === 'demo' ? '' : iconButton('remove-account', 'close', 'Disconnect account', `data-value="${escape(account.id)}"`)}
  </div>`).join('');
}

const domainLogoForm = $('domain-logo-settings');
const domainLogoFields = $('domain-logo-fields');
const domainLogoStatus = $('domain-logo-status');
const publishedDomainLogos = $('published-domain-logos');
const googleDomainLogos = $('google-domain-logos');
let loadedDomainLogoPreferences;

const logoHintKey = () => 'sumi.logoHint.' + state.account.id;
$('dismiss-logo-hint').addEventListener('click', () => {
  localStorage.setItem(logoHintKey(), 'dismissed');
  $('logo-hint').hidden = true;
});

function renderLogoStatus() {
  if (!loadedDomainLogoPreferences) return;
  const { published, google } = loadedDomainLogoPreferences;
  const count = Object.keys(state.avatars?.domains || {}).length;
  domainLogoStatus.textContent = !published && !google ? 'Off. Choose one or both sources for this account.'
    : count ? `${count} sender domain${count === 1 ? '' : 's'} with cached logos.`
    : 'No logos cached yet. Sumi checks recent senders in the background.';
}

function showDomainLogoPreferences(preferences) {
  loadedDomainLogoPreferences = preferences;
  publishedDomainLogos.checked = preferences.published;
  googleDomainLogos.checked = preferences.google;
  $('logo-hint').hidden = preferences.google || preferences.published || Boolean(localStorage.getItem(logoHintKey()));
  renderLogoStatus();
}

async function loadDomainLogoSettings() {
  const account = state.account.id;
  domainLogoForm.hidden = !native || !account || account === 'demo';
  if (domainLogoForm.hidden) return;
  $('logo-legend').textContent = 'Sender logos · ' + state.account.email;
  domainLogoFields.disabled = true;
  domainLogoStatus.textContent = '';
  try {
    const preferences = await call('get_domain_logo_preferences', { account });
    if (state.account.id !== account) return;
    showDomainLogoPreferences(preferences);
    domainLogoFields.disabled = false;
  } catch (error) {
    if (state.account.id === account) domainLogoStatus.textContent = errorMessage(error);
  }
}

domainLogoForm.addEventListener('change', async () => {
  const account = state.account.id;
  const preferences = { published: publishedDomainLogos.checked, google: googleDomainLogos.checked };
  domainLogoFields.disabled = true;
  domainLogoStatus.textContent = '';
  try {
    await call('set_domain_logo_preferences', { account, preferences });
    if (state.account.id !== account) return;
    showDomainLogoPreferences(preferences);
    await reloadAvatars(account);
  } catch (error) {
    if (state.account.id !== account) return;
    showDomainLogoPreferences(loadedDomainLogoPreferences);
    domainLogoStatus.textContent = errorMessage(error);
  } finally {
    if (state.account.id === account) domainLogoFields.disabled = false;
  }
});

async function loadBimiSettings() {
  const account = state.account.id;
  const valid = native && Boolean(account) && account !== 'demo';
  const form = $('bimi-settings');
  form.hidden = !valid;
  if (!valid) return;
  const receiver = $('bimi-receiver');
  receiver.value = '';
  receiver.disabled = true;
  $('save-bimi').disabled = true;
  $('bimi-status').textContent = '';
  try {
    const current = await call('get_bimi_receiver', { account });
    if (state.account.id !== account) return;
    receiver.value = current || '';
    $('bimi-status').textContent = current ? 'Enabled for messages with verified logos.' : 'Off. No receiving server configured.';
    receiver.disabled = false;
    $('save-bimi').disabled = false;
  } catch (error) {
    $('bimi-status').textContent = errorMessage(error);
  }
}

$('bimi-settings').addEventListener('submit', async event => {
  event.preventDefault();
  const account = state.account.id;
  const field = $('bimi-receiver');
  const save = $('save-bimi');
  const status = $('bimi-status');
  const receiver = field.value.trim();
  if (field.disabled) return;
  field.disabled = true;
  save.disabled = true;
  status.textContent = '';
  try {
    await call('set_bimi_receiver', { account, receiver });
    if (state.account.id !== account) return;
    await reloadAvatars(account);
    status.textContent = receiver ? 'Saved. Logos appear after mailbox sync.' : 'BIMI logos turned off.';
    if (receiver) void sync(false);
  } catch (error) {
    status.textContent = errorMessage(error);
  } finally {
    field.disabled = false;
    save.disabled = false;
  }
});

const accountSetup = createAccountSetup({
  connect: (account, password) => call('connect_account', { account, password }),
  activate: async account => {
    state.accounts.push(account);
    state.sampleAvailable = false;
    $('settings').close();
    await switchAccount(account.id);
  },
  onError: error => showToast(errorMessage(error)),
});

function confirmAction(title, detail, action) {
  const dialog = $('confirmation');
  $('confirm-title').textContent = title;
  $('confirm-detail').textContent = detail;
  $('confirm-accept').textContent = action;
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.showModal();
  });
}

async function openAttachment(message, index) {
  if (!message) return;
  if (!native && message.account === 'demo' && message.id === 'garden' && Number(index) === 0) {
    $('preview').showModal();
    return;
  }
  await call('open_attachment', { id: message.id, index: Number(index) });
}

async function download(message, index) {
  if (!message) return;
  if (!native && message.id === 'garden') {
    const link = document.createElement('a');
    link.href = 'assets/courtyard.jpg';
    link.download = 'kyoto-courtyard.jpg';
    link.click();
    return;
  }
  const filename = await call('download_attachment', { id: message.id, index: Number(index) });
  showToast(`Saved to Downloads · ${filename}`);
}

setInterval(() => {
  if (state.query.trim() && !document.hidden) queueCachedSearch();
}, 30_000);

function queueCachedSearch() {
  clearTimeout(searchTimer);
  const version = ++searchVersion;
  const account = state.account.id;
  const query = state.query.trim().toLocaleLowerCase();
  if (native && account && account !== 'demo' && query) {
    searchTimer = setTimeout(async () => {
      try {
        const messages = await call('search_cached_mail', { account, query });
        if (version !== searchVersion || state.account.id !== account || state.query.trim().toLocaleLowerCase() !== query) return;
        cachedSearch = { query, messages };
        if (!messages.some(message => message.id === state.selected)) state.selected = messages[0]?.id ?? null;
        render();
      } catch (error) {
        if (version === searchVersion) showToast(errorMessage(error));
      }
    }, 160);
  }
}

$('search').addEventListener('input', event => {
  clearSelection();
  state.query = event.target.value;
  cachedSearch = undefined;
  queueCachedSearch();
  workspace.classList.remove('reading');
  render();
});

const themeQuery = matchMedia('(prefers-color-scheme: dark)');
const formattedReader = createFormattedReader({
  shortcut: launcherShortcut,
  onError: error => showToast(errorMessage(error)),
});

function updateTheme(theme) {
  const palette = ['indigo', 'moss', 'plum'].includes(theme) ? theme : '';
  const resolvesLight = theme === 'light' || (theme === 'system' && !themeQuery.matches);
  const resolved = resolvesLight ? 'light' : 'dark';
  document.documentElement.dataset.palette = palette;
  document.documentElement.dataset.theme = resolved;
  formattedReader.setTheme(resolved);
}

const preferences = {
  theme: { control: 'theme', fallback: 'dark', apply: updateTheme },
  density: { control: 'density', fallback: 'balanced', apply: density => { document.documentElement.dataset.density = density; } },
  sidebar: { control: 'sidebar-mode', fallback: 'collapsed', apply: mode => {
    workspace.dataset.sidebar = mode;
    toggleNav(false);
  } },
  messageFormat: { control: 'email-format', fallback: 'html', apply: formattedReader.setMode },
  messageWidth: { control: 'message-width', fallback: 'centered', apply: width => {
    workspace.dataset.messageWidth = width;
    formattedReader.setWidth(width);
  } },
};

function setPreference(key, value, persist = true) {
  const { control, fallback, apply } = preferences[key];
  const select = $(control);
  select.value = value || fallback;
  if (!select.value) select.value = fallback;
  apply(select.value);
  if (persist) localStorage.setItem(`mailo.${key}`, select.value);
}

for (const [key, { control }] of Object.entries(preferences)) {
  setPreference(key, localStorage.getItem(`mailo.${key}`), false);
  $(control).addEventListener('change', event => setPreference(key, event.target.value));
}
themeQuery.addEventListener('change', () => updateTheme($('theme').value));
narrowNav.addEventListener('change', () => toggleNav(false));

const swipePreferences = {};
for (const [direction, fallback] of [['left', 'trash'], ['right', 'archive']]) {
  const setting = $('swipe-' + direction);
  const key = 'mailo.swipe.' + direction;
  const stored = localStorage.getItem(key);
  setting.replaceChildren(...swipeChoices.map(([value, label]) => new Option(label, value)));
  setting.value = swipeChoices.some(([value]) => value === stored) ? stored : fallback;
  swipePreferences[direction] = setting.value;
  setting.addEventListener('change', () => {
    swipePreferences[direction] = setting.value;
    localStorage.setItem(key, setting.value);
  });
}
initMessageSwipe($('message-rows'), {
  actionFor(id, direction) {
    if (state.selecting || pendingMoves.has(id)) return;
    const message = (cachedSearch?.messages ?? state.messages).find(item => item.id === id);
    return swipeActionFor(message, swipePreferences[direction]);
  },
  execute(id, action) {
    const message = visibleMessages().find(item => item.id === id);
    void changeMessage(message, action).catch(error => showToast(errorMessage(error)));
  },
});

const launcher = createLauncher({
  commands: launcherCommands,
  execute: async ({ action, value }) => {
    try { await handleAction(action, value, visibleMessages().find(item => item.id === state.selected)); }
    catch (error) { showToast(errorMessage(error)); }
  },
});

const plugins = createPlugins({
  account: () => state.account.id,
  openCalendar: () => state.account.id ? calendar.open(state.account) : accountSetup.open(),
  openLauncher: () => launcher.open(),
  confirm: confirmAction,
  notify: showToast,
  errorMessage,
  onStateChange: () => syncScheduleChrome(),
});

function syncScheduleChrome() {
  const calOpen = calendar.isOpen();
  const agendaOpen = plugins.isAgendaOpen();
  const mode = calOpen ? 'calendar' : agendaOpen ? 'agenda' : '';
  if (mode) document.body.dataset.schedule = mode;
  else delete document.body.dataset.schedule;
  $('tab-agenda').setAttribute('aria-selected', String(mode === 'agenda'));
  $('tab-calendar').setAttribute('aria-selected', String(mode === 'calendar'));
  if (calOpen) $('extension-back').hidden = false;
  else if (!plugins.isOpen()) $('extension-back').hidden = true;
  $('title-agenda').setAttribute('aria-expanded', String(Boolean(mode)));
}

function closeSchedule(restoreFocus = false) {
  if (calendar.isOpen()) calendar.close();
  plugins.showMail(restoreFocus);
  syncScheduleChrome();
}
$('extension-back').addEventListener('click', () => {
  if (calendar.isOpen()) calendar.close();
});

function launcherShortcut(event) {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.repeat || event.isComposing
      || (event.code !== 'Space' && event.key !== ' ')) return false;
  const dialog = document.querySelector('dialog[open]');
  if (dialog && dialog.id !== 'launcher') return false;
  event.preventDefault();
  launcher.open();
  return true;
}

function launcherCommands(searching) {
  const command = (title, glyph, action, section, keywords = '', value) => ({ title, glyph, action, section, keywords, value });
  const commands = [
    command('New message', 'compose', 'compose', 'Mail', 'write compose send email'),
    command('Open Inbox', 'inbox', 'folder', 'Mailbox', 'mailbox go folder', 'inbox'),
    command('Search mail', 'search', 'search', 'Mail', 'find filter'),
    command('Manage plugins', 'extensions', 'extensions', 'Plugins', 'install workspace CSS extensions'),
    ...plugins.commands(),
    command('Open contacts', 'contacts', 'contacts', 'Mail', 'contact book address recipients'),
    command('Open settings', 'settings', 'settings', 'Settings', 'preferences config configuration'),
    ...['Accounts', 'Appearance', 'Reading', 'Notifications', 'Assistant'].map(section =>
      command(section + ' settings', 'settings', 'settings', 'Settings', 'preferences', section.toLowerCase())),
    ...(plugins.isOpen() ? [command('Back to mail', 'left', 'close-plugin', 'Mail')] : []),
    command('Open mail assistant', 'chat', 'assistant', 'Mail', 'AI chat summarize draft'),
    command('Add an email account', 'plus', 'add-account', 'Accounts', 'connect setup onboarding'),
    command('Refresh mailbox', 'refresh', 'sync', 'Mail', 'sync receive fetch'),
    ...folders.filter(([id]) => id !== 'inbox').map(([id, title, glyph]) => command(`Open ${title}`, glyph, 'folder', 'Mailbox', 'mailbox go folder', id)),
    ...(state.account.id === demo.id ? labels.map(label => command(`Open ${label}`, 'inbox', 'folder', 'Label', 'label folder', label)) : []),
    ...availableAccounts().map(account =>
      command(`Switch to ${account.id === demo.id ? 'sample mailbox' : account.name}`, 'mail', 'use-account', 'Accounts', account.email, account.id)),
    command('Use compact density', 'panel', 'density', 'Appearance', 'spacing rows compactness', 'compact'),
    command('Use balanced density', 'panel', 'density', 'Appearance', 'spacing rows compactness', 'balanced'),
    command('Use roomy density', 'panel', 'density', 'Appearance', 'spacing rows compactness', 'roomy'),
    command('Collapse sidebar to icons', 'panel', 'sidebar', 'Appearance', 'zen reduce mailboxes', 'collapsed'),
    command('Expand sidebar', 'panel', 'sidebar', 'Appearance', 'show mailboxes', 'expanded'),
    command('Use dark theme', 'settings', 'theme', 'Appearance', 'night colors', 'dark'),
    command('Use light theme', 'settings', 'theme', 'Appearance', 'day colors', 'light'),
    command('Follow system theme', 'settings', 'theme', 'Appearance', 'colors automatic', 'system'),
    ...['Indigo', 'Moss', 'Plum'].map(name =>
      command(`Use ${name} theme`, 'settings', 'theme', 'Appearance', 'color palette', name.toLowerCase())),
    command('Prefer formatted email', 'mail', 'messageFormat', 'Appearance', 'html format rich', 'html'),
    command('Prefer plain-text email', 'text', 'messageFormat', 'Appearance', 'text format', 'text'),
    command('Center messages', 'panel', 'messageWidth', 'Appearance', 'reader layout narrow', 'centered'),
    command('Use full message width', 'panel', 'messageWidth', 'Appearance', 'reader layout stretch expand', 'full'),
    command('Show unread messages', 'unread', 'unread-filter', 'Mail', 'filter unread only'),
    command('Show all messages', 'mail', 'all', 'Mail', 'clear unread filter'),
    command(state.oldest ? 'Show newest messages first' : 'Show oldest messages first', 'sort', 'sort', 'Mail', 'sort order'),
    command('Keyboard shortcuts', 'keyboard', 'shortcuts', 'Help', 'key hotkey'),
  ];
  const current = visibleMessages().find(message => message.id === state.selected);
  if (current) {
    const localDraft = current.folder === 'drafts' && !current.id.includes(':');
    commands.push(
      ...(localDraft ? [
        command('Edit this draft', 'compose', 'edit', 'Current message'),
        command('Discard this draft', 'trash', 'discard', 'Current message'),
      ] : [
        command('Reply to this message', 'reply', 'reply', 'Current message', 'compose'),
        ...(replyAllRecipients(current, state.account.email) ? [
          command('Reply all', 'replyAll', 'reply-all', 'Current message', 'compose recipients cc'),
        ] : []),
        command('Forward this message', 'forward', 'forward', 'Current message', 'send'),
        ...(['archive', 'trash'].includes(current.folder)
          ? [command('Move message to inbox', 'restore', 'inbox', 'Current message', 'restore')]
          : [command('Archive this message', 'archive', 'archive', 'Current message', 'move')]),
        ...(current.folder === 'trash' ? [] : [command('Move message to trash', 'trash', 'trash', 'Current message', 'delete')]),
      ]),
      command(current.starred ? 'Unstar this message' : 'Star this message', 'star', 'star', 'Current message', 'flag favorite'),
      command(current.unread ? 'Mark message as read' : 'Mark message as unread', 'unread', current.unread ? 'read' : 'unread', 'Current message'),
      command('Next message', 'down', 'next', 'Current message'),
      command('Previous message', 'up', 'previous', 'Current message'),
      ...current.attachments.flatMap((file, index) => [
        command(`Open ${file.name}`, 'paperclip', 'open-attachment', 'Attachment', 'view attachment', String(index)),
        command(`Download ${file.name}`, 'download', 'download', 'Attachment', 'save attachment', String(index)),
      ]),
    );
    if (formattedReader.canLoadImages()) {
      commands.push(command('Show images', 'image', 'email-images', 'Current message', 'external hosted pictures'));
    }
    const senderImageAction = formattedReader.senderImageAction();
    if (senderImageAction) {
      commands.push(command(senderImageAction, 'image', 'sender-images', 'Current message', 'remote pictures preference'));
    }
    if (formattedReader.isAvailable()) {
      commands.push(command(formattedReader.isPlain() ? 'Show formatted message' : 'Read as plain text', 'text', 'toggle-format', 'Current message', 'html format'));
    }
  }
  if (searching) {
    commands.push(...state.messages.map(message =>
      command(cleanMailLabel(message.subject) || '(No subject)', 'mail', 'open-from-launcher', 'Message', `${message.sender} ${message.address} ${message.folder}`, message.id)));
  }
  return commands;
}

function handlePlainLink(event) {
  const link = event.target.closest('#letter-plain a[href]');
  if (!link || (event.type === 'auxclick' && event.button !== 1)) return;
  event.preventDefault();
  openMailLink(link.href, event, error => showToast(errorMessage(error)));
}
$('reader-content').addEventListener('click', handlePlainLink);
$('reader-content').addEventListener('auxclick', handlePlainLink);

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action, value } = button.dataset;
  if (action === 'select-avatar') return selectMessage(value);
  if (action === 'open' && (state.selecting || event.shiftKey || event.ctrlKey || event.metaKey)) {
    selectMessage(value, event.shiftKey);
    return;
  }
  const message = visibleMessages().find(item => item.id === state.selected);
  void handleAction(action, value, message).catch(error => showToast(errorMessage(error)));
});

async function copySender(address) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(address);
  } else {
    const field = document.createElement('textarea');
    field.className = 'visually-hidden';
    field.value = address;
    field.readOnly = true;
    const origin = document.activeElement;
    document.body.append(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    origin?.focus({ preventScroll: true });
    if (!copied) throw new Error('Sumi couldn’t access the clipboard.');
  }
  showToast('Sender address copied.');
}

async function handleAction(action, value, message) {
  switch (action) {
    case 'open': closeSchedule(); return openMessage(value, true);
    case 'extensions': return plugins.showManager();
    case 'close-plugin': return closeSchedule(true);
    case 'agenda-shortcut':
      if (calendar.isOpen()) return closeSchedule(true);
      return plugins.toggleAgenda();
    case 'switch-calendar': return state.account.id ? calendar.open(state.account) : accountSetup.open();
    case 'switch-agenda':
      if (calendar.isOpen()) calendar.close();
      if (!plugins.isAgendaOpen()) return plugins.toggleAgenda();
      return;
    case 'extension-open':
      if (narrowNav.matches) toggleNav(false);
      if (value !== 'calendar' && calendar.isOpen()) calendar.close();
      return plugins.open(value);
    case 'extension-command': return plugins.open(...value.split(':'));
    case 'select-message': return selectMessage(message?.id, false, true);
    case 'toggle-selection':
      if (state.selecting) clearSelection();
      else state.selecting = true;
      renderList(state, visibleMessages());
      return;
    case 'select-visible': return selectVisible();
    case 'bulk-archive': return moveChecked('archive');
    case 'bulk-trash': return moveChecked('trash');
    case 'copy-sender': return message?.address && copySender(message.address);
    case 'open-from-launcher': {
      const match = visibleMessages().find(item => item.id === value);
      if (!match) return;
      await handleAction('folder', match.folder);
      return openMessage(value, true);
    }
    case 'search': $('search').focus(); return;
    case 'launcher': return launcher.open();
    case 'theme': case 'density': case 'sidebar': case 'messageFormat': case 'messageWidth': return setPreference(action, value);
    case 'toggle-format': return formattedReader.toggle();
    case 'toggle-original': return formattedReader.toggleOriginal();
    case 'email-images': return formattedReader.loadImages();
    case 'sender-images': return formattedReader.changeImagePreference();
    case 'choose-contact-photo':
      if (!message) return;
      photoTarget = message;
      $('contact-photo-file').click();
      $('letter-format').hidePopover();
      return;
    case 'remove-contact-photo':
      if (message) {
        $('letter-format').hidePopover();
        await saveContactPhoto(message, null);
      }
      return;
    case 'previous': return step(-1);
    case 'next': return step(1);
    case 'back': workspace.classList.remove('reading'); document.querySelector('.message-row[aria-current]')?.focus(); return;
    case 'close-sidebar': toggleNav(false); document.querySelector('.sidebar-toggle').focus(); return;
    case 'navigation':
      if (narrowNav.matches) toggleNav(!workspace.classList.contains('nav-open'));
      else setPreference('sidebar', workspace.dataset.sidebar === 'expanded' ? 'collapsed' : 'expanded');
      return;
    case 'folder':
      closeSchedule();
      clearSelection();
      state.folder = value;
      state.query = '';
      state.unread = false;
      state.selected = null;
      $('search').value = '';
      workspace.classList.remove('reading');
      toggleNav(false);
      render();
      $('message-list').scrollTop = 0;
      return;
    case 'all': case 'unread-filter':
      clearSelection();
      state.unread = action === 'unread-filter';
      render();
      return;
    case 'sort': state.oldest = !state.oldest; rangeBase = undefined; render(); $('message-list').scrollTop = 0; return;
    case 'read': case 'unread': case 'star': case 'archive': case 'inbox': case 'trash': return changeMessage(message, action);
    case 'discard':
      if (!message || !await confirmAction('Discard this draft?', 'This will permanently remove the draft from this device.', 'Discard draft')) return;
      return removeFromList([message], async () => {
        await call('discard_draft', { id: message.id });
        return { moved: [message.id] };
      }, () => 'Draft discarded.');
    case 'compose': case 'reply': case 'reply-all': case 'forward': case 'edit': return openComposer(action, message);
    case 'save-close': return finishCompose(false);
    case 'remove-file': currentDraft.files.splice(Number(value), 1); showFiles(); return;
    case 'assistant': mailAssistant.open(); return;
    case 'contacts': return contactBook.open(state.account.id);
    case 'settings-calendar': $('settings').close(); return handleAction('calendar');
    case 'calendar': return state.account.id ? calendar.open(state.account) : accountSetup.open();
    case 'sender-logos':
      $('letter-format')?.hidePopover?.();
      await handleAction('settings', 'accounts');
      domainLogoForm.scrollIntoView({ block: 'center' });
      return;
    case 'settings':
      renderAccounts();
      settingsNavigation.open(value);
      void loadDomainLogoSettings();
      void loadBimiSettings();
      void loadAssistantSettings();
      return;
    case 'close-settings': case 'close-preview': case 'close-shortcuts': case 'close-launcher': $(action.slice(6)).close(); return;
    case 'add-account': accountSetup.open(); return;
    case 'use-account': $('settings').close(); return switchAccount(value);
    case 'remove-account':
      if (!await confirmAction('Disconnect account?', 'This removes the cached mailbox and drafts from this device.', 'Disconnect')) return;
      await call('remove_account', { account: value });
      state.accounts = await call('list_accounts');
      if (state.account.id === value) await switchAccount();
      renderAccounts();
      void loadDomainLogoSettings();
      void loadBimiSettings();
      showToast('Account disconnected.');
      return;
    case 'shortcuts': $('shortcuts').showModal(); return;
    case 'preview': $('preview').showModal(); return;
    case 'open-attachment': return openAttachment(message, value);
    case 'download': return download(message, value);
    case 'sync': return sync(true);
  }
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || $('message-menu').matches(':popover-open') || launcherShortcut(event) || document.querySelector('dialog[open]')) return;
  if (state.selecting && event.key === 'Escape') {
    event.preventDefault();
    clearSelection();
    renderList(state, visibleMessages());
    $('toggle-selection').focus({ preventScroll: true });
    return;
  }
  if (state.selecting && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
      && !event.target.closest('input, textarea, select, [contenteditable]') && event.target.closest('.list-pane')) {
    event.preventDefault();
    selectVisible(false);
    return;
  }
  if (event.key === 'Escape' && calendar.isOpen() && !document.querySelector('dialog:modal')) {
    event.preventDefault();
    closeSchedule(true);
    return;
  }
  if (event.key === 'Escape' && workspace.classList.contains('nav-open')) {
    event.preventDefault();
    void handleAction('close-sidebar');
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    $('search').focus();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.target.closest('input, textarea, select, [contenteditable]')) return;
  const action = { n: 'compose', j: 'next', k: 'previous', r: 'reply' }[event.key.toLowerCase()];
  if (!action || (action === 'reply' && !state.selected)) return;
  event.preventDefault();
  const message = visibleMessages().find(item => item.id === state.selected);
  void handleAction(action, undefined, message).catch(error => showToast(errorMessage(error)));
});

async function androidBack() {
  const popover = document.querySelector('[popover]:popover-open');
  if (popover) return popover.hidePopover();
  const dialog = Array.from(document.querySelectorAll('dialog:modal')).at(-1);
  if (dialog) {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    return;
  }
  if (calendar.isOpen()) return closeSchedule(true);
  if (workspace.classList.contains('nav-open')) return handleAction('close-sidebar');
  if (['workspace', 'panel'].includes(workspace.dataset.extension)) return handleAction('close-plugin');
  if (workspace.classList.contains('reading') && matchMedia('(max-width: 560px)').matches) {
    return handleAction('back');
  }
  if (state.selecting) return handleAction('toggle-selection');
  return call('background_android');
}

const notificationToggle = $('mail-notifications');
const notificationStatus = $('notification-status');
if (native) {
  if (android) {
    void window.__TAURI__.core.addPluginListener('app', 'back-button', () => {
      void androidBack().catch(error => showToast(errorMessage(error)));
    }).catch(error => showToast(errorMessage(error)));
  }
  void call('notification_settings').then(active => {
    if (active == null) return;
    notificationToggle.checked = active;
    $('notification-settings').hidden = false;
    $('notification-unavailable').hidden = true;
    $('settings-notifications').removeAttribute('tabindex');
  }).catch(error => showToast(errorMessage(error)));
  window.__TAURI__.event.listen('sumi-domain-logos-refreshed', ({ payload }) => {
    if (payload === state.account.id) void reloadAvatars(payload).catch(() => {});
  }).catch(error => showToast(errorMessage(error)));
  window.__TAURI__.event.listen('sumi-inbox-ready', ({ payload }) => {
    if (payload === state.account.id && state.folder === 'inbox' && !state.syncing.has(payload)) {
      void reload().catch(() => {});
    }
  }).catch(error => showToast(errorMessage(error)));
  window.__TAURI__.event.listen('sumi-folders-refreshed', ({ payload }) => {
    if (payload === state.account.id && state.folder !== 'inbox' && !state.syncing.has(payload)) {
      void reload().catch(() => {});
    }
  }).catch(error => showToast(errorMessage(error)));
  window.__TAURI__.event.listen('sumi-inbox-refreshed', ({ payload }) => {
    if (payload === state.account.id && state.folder === 'inbox' && !state.syncing.has(payload)) {
      void reload().catch(() => {});
    }
  }).catch(error => showToast(errorMessage(error)));
}
notificationToggle.addEventListener('change', async () => {
  notificationToggle.disabled = true;
  notificationStatus.textContent = '';
  try { await call('set_mail_notifications', { active: notificationToggle.checked }); }
  catch (error) {
    notificationToggle.checked = !notificationToggle.checked;
    notificationStatus.textContent = errorMessage(error);
  }
  finally { notificationToggle.disabled = false; }
});
$('test-notification').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  notificationStatus.textContent = '';
  try {
    await call('test_system_notification');
    notificationStatus.textContent = 'Test notification sent.';
  } catch (error) { notificationStatus.textContent = errorMessage(error); }
  finally { button.disabled = false; }
});

try {
  state.accounts = await call('list_accounts');
  state.sampleAvailable = state.accounts.length === 0 && !await call('has_connected_account');
  await switchAccount(localStorage.getItem('mailo.account'), false);
  if (state.account.id && state.account.id !== 'demo') void sync(false);
  if (state.sampleAvailable && !localStorage.getItem('mailo.onboarded')) accountSetup.open(true);
  window.setInterval(() => {
    if (!document.hidden && state.folder !== 'inbox') void sync(false);
  }, 3 * 60 * 1000);
} catch (error) {
  render();
  showToast(errorMessage(error));
}

if (linuxUpdater || (native && android)) void initUpdater({ errorMessage, android });
