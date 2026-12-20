const invoke = window.__TAURI__?.core?.invoke;
export const native = Boolean(invoke);
export const android = /\bAndroid\b/i.test(navigator.userAgent);
const demoKey = 'mailo.preview.messages.v1';
const draftKey = 'mailo.preview.drafts.v1';
const contactsKey = 'mailo.preview.contacts.v1';
const pluginsKey = 'sumi.preview.plugins.v1';
const addressFields = ['to', 'cc', 'bcc'];
const previewRecipients = draft => addressFields.flatMap(field => (draft[field] || '').split(','))
  .map(email => email.trim()).filter(Boolean);
const previewAddress = /^[^@\s,<>]+@[^@\s,<>]+$/u;

function previewContacts() {
  return JSON.parse(localStorage.getItem(contactsKey) || '{"autoSave":false,"contacts":[]}');
}

let previewMessages;
const fileSize = file => Math.floor(file.content.replace(/=+$/, '').length * 3 / 4);

async function preview(command, args) {
  if (command.includes('workspace_plugin')) {
    const plugins = JSON.parse(localStorage.getItem(pluginsKey) || '[]');
    const id = args?.id ?? args?.package?.manifest.id;
    const entry = plugins.find(plugin => plugin.manifest.id === id);
    if (command === 'workspace_plugins') return plugins.map(({ manifest, enabled, bundledAgenda }) => ({ manifest, enabled, bundledAgenda }));
    switch (command) {
      case 'preview_workspace_plugin':
      case 'read_workspace_plugin_state':
      case 'write_workspace_plugin_state':
        if (!entry?.enabled) throw new Error('Plugin unavailable.');
        if (command === 'preview_workspace_plugin') return entry.html;
        if (command === 'read_workspace_plugin_state') return entry.data;
        entry.data = args.value;
        break;
      case 'install_workspace_plugin':
        if (entry) Object.assign(entry, args.package, { bundledAgenda: args.bundledAgenda === true });
        else {
          if (plugins.length >= 50) throw new Error('Sumi already has 50 installed plugins.');
          plugins.push({ ...args.package, enabled: true, data: null, bundledAgenda: args.bundledAgenda === true });
        }
        break;
      case 'enable_workspace_plugin':
        if (entry) entry.enabled = args.enabled;
        break;
      case 'remove_workspace_plugin':
        if (entry) plugins.splice(plugins.indexOf(entry), 1);
        break;
      default:
        throw new Error('Unrecognized plugin request.');
    }
    localStorage.setItem(pluginsKey, JSON.stringify(plugins));
    return;
  }
  previewMessages ??= JSON.parse(localStorage.getItem(demoKey) || 'null')
    ?? await fetch('./demo.json').then(response => response.json());
  const drafts = JSON.parse(localStorage.getItem(draftKey) || '{}');
  if (command === 'calendar_settings') return { server: '', username: 'hana@example.com', useMailPassword: false };
  if (command === 'list_calendar_accounts') return [{ id: 'demo', server: '', username: 'hana@example.com', useMailPassword: false, google: false }];
  if (command === 'list_calendars') return [{ url: 'sample-calendar', name: 'Sample calendar', writable: true }];
  if (['calendar_events', 'save_calendar_event', 'delete_calendar_event'].includes(command)) {
    const key = 'sumi.preview.calendar.v1';
    let events = JSON.parse(localStorage.getItem(key) || '[]');
    if (command === 'calendar_events') return events;
    if (command === 'delete_calendar_event') events = events.filter(event => event.resource !== args.resource);
    else {
      const resource = args.event.resource || crypto.randomUUID();
      events = events.filter(event => event.resource !== resource);
      events.push({ ...args.event, resource, etag: crypto.randomUUID() });
    }
    localStorage.setItem(key, JSON.stringify(events));
    return;
  }
  if (command === 'get_message_html') {
    const saved = previewMessages.find(message => message.id === args.id)?.html;
    if (saved) return { html: saved };
    if (args.id !== 'field') return null;
    const [html, file] = await Promise.all([
      fetch('./sample-letter.html').then(response => response.text()),
      fetch('./assets/courtyard.jpg').then(response => response.blob()),
    ]);
    const image = await new Promise(resolve => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result));
      reader.readAsDataURL(file);
    });
    return { html: html.replace('cid:mailo-courtyard', image) };
  }
  if (['list_contacts', 'save_contact', 'remove_contact', 'set_auto_save_contacts', 'suggest_recipients'].includes(command)) {
    const book = previewContacts();
    if (command === 'list_contacts') return book;
    if (command === 'suggest_recipients') {
      const query = args.query.toLowerCase();
      const excluded = new Set(args.excluded.map(email => email.toLowerCase()));
      const contacts = new Map(book.contacts.map(contact => [contact.email.toLowerCase(), { ...contact, source: 'Contacts' }]));
      for (const message of previewMessages) {
        if (message.account !== args.account || message.folder !== 'sent') continue;
        for (const email of previewRecipients(message).filter(email => previewAddress.test(email))) {
          if (!contacts.has(email.toLowerCase())) contacts.set(email.toLowerCase(), { email, name: '', source: 'Sent' });
        }
      }
      return [...contacts.values()].filter(({ email, name }) => !excluded.has(email.toLowerCase())
        && (email.toLowerCase().includes(query) || name.toLowerCase().includes(query))).slice(0, 8);
    }
    if (command === 'set_auto_save_contacts') book.autoSave = args.enabled;
    if (command === 'remove_contact') book.contacts = book.contacts.filter(contact => contact.email !== args.email);
    if (command === 'save_contact') {
      const { name, email } = args.contact;
      if (!previewAddress.test(email)) throw new Error('Enter a valid contact email address.');
      if (book.contacts.some(contact => contact.email !== args.original && contact.email.toLowerCase() === email.toLowerCase())) {
        throw new Error('That email address is already in your contacts.');
      }
      book.contacts = book.contacts.filter(contact => contact.email !== args.original);
      book.contacts.push({ name, email });
      book.contacts.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
    }
    localStorage.setItem(contactsKey, JSON.stringify(book));
    return;
  }
  if (command === 'list_accounts') return [];
  if (command === 'get_assistant_settings') return null;
  if (command === 'get_codex_connection') throw new Error('Open the Sumi desktop app to check Codex sign-in.');
  if (command === 'move_selected_messages' && args.account === 'demo' && ['archive', 'trash'].includes(args.operation)) {
    const seen = new Set();
    const targets = args.selection.map(({ id, folder }) => {
      const match = previewMessages.find(message => message.id === id && message.account === args.account && message.folder === folder);
      if (!match || folder === 'drafts' || folder === args.operation || seen.has(id)) {
        throw new Error('Review the selected messages before moving them.');
      }
      seen.add(id);
      return match;
    });
    for (const message of targets) message.folder = args.operation;
    localStorage.setItem(demoKey, JSON.stringify(previewMessages));
    return { moved: targets.map(message => message.id), warning: null };
  }
  if (command === 'clear_assistant_inbox' && args.account === 'demo' && ['archive', 'trash'].includes(args.operation)) {
    const ids = new Set(args.ids);
    let count = 0;
    for (const message of previewMessages) {
      if (message.account === 'demo' && message.folder === 'inbox' && ids.has(message.id)) {
        message.folder = args.operation;
        count++;
      }
    }
    localStorage.setItem(demoKey, JSON.stringify(previewMessages));
    return count;
  }
  if (command === 'has_connected_account') return false;
  if (command === 'list_messages') return structuredClone(previewMessages.map(({ html, ...message }) => message));
  if (command === 'get_draft') return drafts[args.id];
  if (command === 'sync_account') return;
  if (command === 'discard_draft') {
    previewMessages = previewMessages.filter(message => message.id !== args.id || message.folder !== 'drafts');
    delete drafts[args.id];
  } else if (command === 'save_draft' || command === 'send_message') {
    const draft = args.draft;
    const sent = command === 'send_message';
    const recipients = previewRecipients(draft);
    if (sent && (!recipients.length || recipients.some(email => !previewAddress.test(email)))) {
      throw new Error('Enter valid email addresses separated by commas.');
    }
    if (sent) {
      const book = previewContacts();
      if (book.autoSave) {
        const saved = new Set(book.contacts.map(contact => contact.email.toLowerCase()));
        for (const email of recipients) {
          if (saved.has(email.toLowerCase())) continue;
          book.contacts.push({ email, name: '' });
          saved.add(email.toLowerCase());
        }
        localStorage.setItem(contactsKey, JSON.stringify(book));
      }
    }
    previewMessages = previewMessages.filter(message => message.id !== draft.id);
    previewMessages.push({
      ...draft, files: undefined, folder: sent ? 'sent' : 'drafts', sender: 'Hana Mori',
      address: 'hana@example.com', date: new Date().toISOString(), unread: false, starred: false,
      attachments: draft.files.map(file => ({ name: file.name, size: fileSize(file) })),
    });
    if (sent) delete drafts[draft.id];
    else drafts[draft.id] = draft;
  } else if (command === 'update_message') {
    const message = previewMessages.find(item => item.id === args.id);
    if (!message) throw new Error('This message is no longer available.');
    if (args.action === 'read') message.unread = false;
    else if (args.action === 'unread') message.unread = true;
    else if (args.action === 'star') message.starred = !message.starred;
    else message.folder = args.action;
    if (['read', 'unread', 'star'].includes(args.action)) {
      localStorage.setItem(demoKey, JSON.stringify(previewMessages));
      return { id: message.id, unread: message.unread, starred: message.starred };
    }
  } else {
    throw new Error('Open the Sumi desktop app to use this feature.');
  }
  localStorage.setItem(demoKey, JSON.stringify(previewMessages));
  localStorage.setItem(draftKey, JSON.stringify(drafts));
}
export function call(command, args = {}) {
  return invoke ? invoke(command, args) : preview(command, args);
}
