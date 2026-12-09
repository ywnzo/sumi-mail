import { call } from './api.js';
import { $, escape } from './render.js';
import { icon } from './icons.js';

export function createContactBook({ confirm, errorMessage }) {
  const dialog = $('contacts');
  const search = $('contacts-search');
  const form = $('contact-form');
  const add = $('contact-add');
  const list = $('contacts-list');
  const autoSave = $('contacts-auto-save');
  const status = $('contacts-status');
  let account;
  let book;
  let original;
  let busy = false;

  function render() {
    const query = search.value.trim().toLowerCase();
    const matches = book?.contacts.filter(({ email, name }) =>
      email.toLowerCase().includes(query) || name.toLowerCase().includes(query)) || [];
    list.innerHTML = matches.map(({ email, name }) =>
      `<li><div><strong>${escape(name || email)}</strong>${name ? `<small>${escape(email)}</small>` : ''}</div>
        <button type="button" class="icon-button" data-edit="${escape(email)}" aria-label="Edit ${escape(name || email)}" title="Edit contact">${icon('compose')}</button>
      </li>`).join('');
    $('contacts-empty').textContent = !book || matches.length ? ''
      : query ? 'No matching contacts.' : 'No contacts yet.';
  }

  function edit(contact) {
    original = contact?.email;
    add.hidden = true;
    form.hidden = false;
    form.elements.name.value = contact?.name || '';
    form.elements.email.value = original || '';
    $('contact-remove').hidden = !original;
    status.textContent = '';
    form.elements.name.focus();
  }

  function closeEditor() {
    add.hidden = false;
    form.hidden = true;
    original = undefined;
  }

  async function refresh() {
    const current = account;
    const updated = await call('list_contacts', { account: current });
    if (account !== current || !dialog.open) return;
    book = updated;
    autoSave.checked = book.autoSave;
    render();
  }

  async function open(id) {
    if (dialog.open) return;
    account = id;
    book = undefined;
    search.value = '';
    autoSave.checked = false;
    autoSave.disabled = true;
    add.disabled = true;
    closeEditor();
    render();
    status.textContent = 'Loading contacts…';
    dialog.showModal();
    try {
      await refresh();
      status.textContent = '';
      add.disabled = false;
      autoSave.disabled = false;
    } catch (error) {
      status.textContent = errorMessage(error);
    }
  }

  async function change(operation) {
    if (busy) return;
    busy = true;
    autoSave.disabled = true;
    add.disabled = true;
    for (const control of form.elements) control.disabled = true;
    status.textContent = '';
    try {
      await operation();
      await refresh();
    } catch (error) {
      autoSave.checked = book?.autoSave ?? false;
      status.textContent = errorMessage(error);
    } finally {
      busy = false;
      autoSave.disabled = false;
      add.disabled = false;
      for (const control of form.elements) control.disabled = false;
    }
  }

  $('contacts-close').addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  add.addEventListener('click', () => edit());
  $('contact-cancel').addEventListener('click', () => { closeEditor(); add.focus(); });
  search.addEventListener('input', render);
  list.addEventListener('click', event => {
    const trigger = event.target.closest('[data-edit]');
    if (!trigger || busy) return;
    edit(book.contacts.find(contact => contact.email === trigger.dataset.edit));
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const contact = { name: form.elements.name.value.trim(), email: form.elements.email.value.trim() };
    void change(async () => {
      await call('save_contact', { account, contact, original });
      closeEditor();
      search.focus();
    });
  });
  $('contact-remove').addEventListener('click', async () => {
    if (!await confirm('Remove contact?', `Remove ${original} from your contact book?`, 'Remove contact')) return;
    await change(async () => {
      await call('remove_contact', { account, email: original });
      closeEditor();
      search.focus();
    });
  });
  autoSave.addEventListener('change', () => {
    const enabled = autoSave.checked;
    void change(() => call('set_auto_save_contacts', { account, enabled }));
  });

  return { open };
}
