import { createAgendaDockResize } from './agenda-dock-resize.js';
import { agendaWindow, groupAgendaWeek } from './agenda-week.js';
import { dayKey, icalUTC } from './calendar-dates.js';
import { holidaysInRange } from './holidays.js';
import { readAgendaCache, writeAgendaCache } from './schedule-cache.js';
import { call, native } from './api.js';
import { icon } from './icons.js';
import { $, escape } from './render.js';
import { parsePlugin, pluginFileLimit, validCalendarRange } from './plugin-format.js';

const cssKey = 'sumi.workspace.css';
const preferencesKey = 'sumi.workspace.extensions';
const agendaDockKey = 'sumi.workspace.agenda-dock';
const builtinCalendar = {
  manifest: { id: 'calendar', name: 'Calendar', description: 'CalDAV and Google Calendar', permissions: [], network: [], commands: [] },
  native: true,
};

export function createPlugins({ account, openCalendar, openLauncher, confirm, notify, errorMessage, onStateChange }) {
  const manager = $('extensions');
  const view = $('extension-view');
  const back = $('extension-back');
  const agendaButton = $('title-agenda');
  const agendaDock = $('agenda-dock');
  const wide = matchMedia('(min-width: 1320px)');
  let accountReady = false;
  agendaDock.checked = localStorage.getItem(agendaDockKey) === '1';
  const workspace = $('workspace');
  const resizeAgendaDock = createAgendaDockResize(workspace, view, $('agenda-divider'));
  const nav = $('extension-nav');
  const list = $('extension-list');
  const status = $('extension-status');
  let preferences;
  try { preferences = Object.assign(Object.create(null), JSON.parse(localStorage.getItem(preferencesKey) || '{}')); }
  catch { preferences = Object.create(null); }
  let installed = [];
  let active;
  let cssUrl;
  let changing = false;

  function setPreference(id, next) {
    preferences[id] = { ...preferences[id], ...next };
    localStorage.setItem(preferencesKey, JSON.stringify(preferences));
  }

  function records() {
    return [{ ...builtinCalendar, enabled: preferences.calendar?.enabled !== false }, ...installed];
  }

  function find(id) { return records().find(entry => entry.manifest.id === id); }
  function placement(id) { return preferences[id]?.placement === 'panel' ? 'panel' : 'workspace'; }
  function report(error) { status.textContent = errorMessage(error); }

  function render() {
    nav.innerHTML = records().filter(entry => entry.enabled && preferences[entry.manifest.id]?.pinned !== false)
      .map(({ manifest }) => '<button type="button" class="nav-button" data-action="extension-open" data-value="' +
        escape(manifest.id) + '" aria-label="' + escape(manifest.name) + '" title="' + escape(manifest.name) + '"' +
        (active?.id === manifest.id && active.placement !== 'dock' ? ' aria-current="page"' : '') + '>' + icon(manifest.id === 'calendar' ? 'calendar' : 'extensions') +
        '<span class="sidebar-text">' + escape(manifest.name) + '</span></button>').join('');
    list.innerHTML = records().map(({ manifest, enabled, native: integrated }) => {
      const id = manifest.id;
      const permissions = (manifest.permissions.includes('calendar.read') ? ['Read the active account’s calendar'] : []).concat(manifest.network);
      return '<section class="extension-row" data-plugin="' + escape(id) + '"><div class="extension-row-heading"><div><strong>' +
        escape(manifest.name) + '</strong><p>' + escape(manifest.description || (integrated ? 'Built in' : 'Local plugin')) + '</p></div>' +
        '<button type="button" class="button" data-extension-op="open"' + (!enabled ? ' disabled' : '') + '>Open</button></div>' +
        (permissions.length ? '<p class="extension-permissions">' + escape(permissions.join(' · ')) + '</p>' : '') +
        '<div class="extension-options"><label><input type="checkbox" data-extension-op="enabled"' + (enabled ? ' checked' : '') + '> Enabled</label>' +
        '<label><input type="checkbox" data-extension-op="pinned"' + (preferences[id]?.pinned !== false ? ' checked' : '') + '> In sidebar</label>' +
        (integrated ? '' : '<label class="extension-placement">Open in <select data-extension-op="placement"><option value="workspace"' +
          (placement(id) === 'workspace' ? ' selected' : '') + '>Workspace</option><option value="panel"' +
          (placement(id) === 'panel' ? ' selected' : '') + '>Reader pane</option></select></label>' +
          '<button type="button" class="button" data-extension-op="remove">Remove</button>') + '</div></section>';
    }).join('');
    $('install-agenda').hidden = Boolean(find('agenda'));
  }

  async function refresh() {
    installed = await call('workspace_plugins');
    if (active && !find(active.id)?.enabled) close();
    syncAgendaDock();
    render();
  }

  function applyCss(css) {
    const url = css.trim() ? URL.createObjectURL(new Blob([css], { type: 'text/css' })) : '';
    const link = $('extension-workspace-css');
    if (url) link.href = url;
    else link.removeAttribute('href');
    if (cssUrl) URL.revokeObjectURL(cssUrl);
    cssUrl = url;
  }

  function showManager() {
    if (manager.open) return;
    status.textContent = '';
    $('extension-css').value = localStorage.getItem(cssKey) || '';
    manager.showModal();
    render();
  }

  function focusMail(id) {
    const entry = Array.from(nav.querySelectorAll('button')).find(button => button.dataset.value === id);
    const candidates = [entry, $('search'), $('reader-toolbar').querySelector('button'), agendaButton];
    candidates.find(element => element?.getClientRects().length)?.focus({ preventScroll: true });
  }

  function applyPlacement() {
    const visible = Boolean(active && (active.placement !== 'dock' || wide.matches));
    view.hidden = !visible;
    back.hidden = !visible || active?.placement === 'dock';
    if (visible) workspace.dataset.extension = active.placement;
    else delete workspace.dataset.extension;
    resizeAgendaDock(visible && active?.placement === 'dock');
    const agendaVisible = visible && active?.id === 'agenda';
    agendaButton.setAttribute('aria-expanded', String(agendaVisible));
    agendaButton.title = !agendaVisible ? 'Open Agenda'
      : active.placement === 'dock' ? 'Expand Agenda' : 'Back to mail';
    onStateChange?.();
  }

  function close() {
    if (!active) return;
    active.frame.remove();
    active = undefined;
    applyPlacement();
    render();
  }

  function canDockAgenda() {
    const agenda = find('agenda');
    return accountReady && agendaDock.checked && agenda?.enabled && agenda.bundledAgenda;
  }

  function syncAgendaDock() {
    if (active?.placement === 'dock') {
      if (canDockAgenda()) applyPlacement();
      else close();
    } else if (!active && wide.matches && canDockAgenda()) {
      void open('agenda', undefined, 'dock').catch(error => notify(errorMessage(error)));
    }
  }

  function showMail(restoreFocus = false) {
    if (active?.placement === 'dock') return;
    const id = active?.id;
    if (id === 'agenda' && wide.matches && canDockAgenda()) {
      active.placement = 'dock';
      applyPlacement();
      render();
    } else {
      close();
      syncAgendaDock();
    }
    if (restoreFocus) focusMail(id);
  }

  async function toggleAgenda() {
    if (!find('agenda')?.enabled) {
      showManager();
      if (find('agenda')) status.textContent = 'Enable Agenda to open it.';
      return;
    }
    if (active?.id === 'agenda' && active.placement !== 'dock') showMail(true);
    else await open('agenda', undefined, active?.placement === 'dock' ? 'workspace' : placement('agenda'));
  }

  const appearance = () => ({ theme: document.documentElement.dataset.theme, palette: document.documentElement.dataset.palette });

  function send(target, data) {
    if (active === target) target.frame.contentWindow?.postMessage({ ...data, session: target.session }, '*');
  }

  async function open(id, command, mode = placement(id)) {
    const entry = find(id);
    if (!entry?.enabled) throw new Error('This plugin is disabled.');
    if (manager.open && mode !== 'dock') manager.close();
    if (entry.native) return openCalendar();
    if (active?.id === id) {
      if (active.placement !== mode) {
        active.placement = mode;
        applyPlacement();
        render();
        if (mode !== 'dock') back.focus({ preventScroll: true });
      }
      if (command) {
        if (active.ready) send(active, { sumi: 'command', command });
        else active.command = command;
      }
      return;
    }
    close();
    const frame = document.createElement('iframe');
    frame.title = entry.manifest.name;
    frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    frame.referrerPolicy = 'no-referrer';
    const target = { id, frame, placement: mode, command, session: crypto.randomUUID(), inflight: 0, calendars: new Set() };
    active = target;
    view.setAttribute('aria-label', entry.manifest.name);
    $('extension-frame').replaceChildren(frame);
    applyPlacement();
    if (mode !== 'dock') back.focus({ preventScroll: true });
    render();
    if (native) {
      frame.src = location.protocol === 'tauri:' ? 'sumi-plugin://localhost/' + id
        : location.protocol + '//sumi-plugin.localhost/' + id;
    } else {
      try {
        const [script, html] = await Promise.all([
          fetch('./plugin-bridge.js').then(response => response.text()),
          call('preview_workspace_plugin', { id }),
        ]);
        if (active !== target) return;
        const origins = entry.manifest.network.join(' ') || "'none'";
        frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; media-src data: blob:; connect-src ' +
          origins + '; form-action \'none\'; base-uri \'none\'"><script>' + script + '</script>' + html;
      } catch (error) {
        if (active === target) close();
        throw error;
      }
    }
  }

  async function request(target, method, value) {
    if (method === 'agenda.week' || method === 'agenda.weekCached' || method === 'agenda.changeTask') {
      if (target.id !== 'agenda' || !find(target.id)?.bundledAgenda) {
        throw new Error('Calendar and task access is available to the bundled Agenda.');
      }
      const current = account();
      if (method === 'agenda.weekCached') {
        const { start } = agendaWindow();
        return current ? readAgendaCache(current, dayKey(start)) : null;
      }
      if (method === 'agenda.week') {
        const { start, end } = agendaWindow();
        const result = current && current !== 'demo'
          ? await call('workspace_agenda_week', { account: current, start: icalUTC(start), end: icalUTC(end) })
          : null;
        let holidayIds = [];
        try {
          const saved = JSON.parse(localStorage.getItem('sumi.calendar.holidays') || '[]');
          if (Array.isArray(saved)) holidayIds = saved;
        } catch { holidayIds = []; }
        const holidayEvents = holidayIds.flatMap(id => holidaysInRange(id, start, end));
        const combined = {
          ...(result ?? {}),
          events: [...(result?.events ?? []), ...holidayEvents],
        };
        const payload = {
          ...groupAgendaWeek(combined, start),
          connected: result != null || holidayEvents.length > 0,
          lists: result?.lists ?? [],
          skipped: (result?.skipped ?? 0) + (result?.skippedEvents ?? 0),
        };
        if (current) writeAgendaCache(current, payload);
        return payload;
      }
      if (!current || current === 'demo') throw new Error('Connect a CalDAV task list before editing tasks.');
      if (typeof value?.calendar !== 'string' || value.calendar.length > 4096 || typeof value.change !== 'object') {
        throw new Error('Invalid CalDAV task update.');
      }
      return call('change_workspace_agenda_task', { account: current, calendar: value.calendar, change: value.change });
    }
    if (method === 'storage.get') return call('read_workspace_plugin_state', { id: target.id });
    if (method === 'storage.set') {
      const serialized = JSON.stringify(value);
      if (serialized == null || new TextEncoder().encode(serialized).length > 64 * 1024) throw new Error('Plugin data exceeds 64 KB.');
      return call('write_workspace_plugin_state', { id: target.id, value: JSON.parse(serialized) });
    }
    if (method !== 'calendar.list' && method !== 'calendar.events') throw new Error('Unrecognized plugin request.');
    const currentAccount = account();
    if (!find(target.id)?.manifest.permissions.includes('calendar.read')) throw new Error('Calendar access has not been granted.');
    if (!currentAccount || currentAccount === 'demo') throw new Error('Connect a calendar for the active account first.');
    if (method === 'calendar.list') {
      const calendars = await call('list_calendars', { account: currentAccount });
      target.calendars = new Set(calendars.map(({ url }) => url));
      target.calendarAccount = currentAccount;
      return calendars.map(({ url, name }) => ({ url, name }));
    }
    if (!value || target.calendarAccount !== currentAccount || !target.calendars.has(value.calendar)
        || !validCalendarRange(value.start, value.end)) throw new Error('Choose a discovered calendar and a date range up to 45 days.');
    const { calendar, start, end } = value;
    return call('calendar_events', { account: currentAccount, calendar, start, end });
  }

  window.addEventListener('message', async event => {
    const target = active;
    const data = event.data;
    if (!target || event.source !== target.frame.contentWindow || event.origin !== 'null' || !data || typeof data !== 'object') return;
    if (data.sumi === 'ready') {
      if (target.ready) return;
      target.ready = true;
      send(target, { sumi: 'init', ...appearance() });
      if (target.command) send(target, { sumi: 'command', command: target.command });
      return;
    }
    if (data.session !== target.session) return;
    if (data.sumi === 'shortcut') { openLauncher(); return; }
    if (data.sumi !== 'request' || typeof data.id !== 'string' || data.id.length > 64 || target.inflight >= 4) return;
    target.inflight++;
    try { send(target, { sumi: 'response', id: data.id, value: await request(target, data.method, data.value) }); }
    catch (error) { send(target, { sumi: 'response', id: data.id, error: errorMessage(error) }); }
    finally { target.inflight--; }
  });

  new MutationObserver(() => {
    if (active) send(active, { sumi: 'theme', ...appearance() });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });

  async function install(packageData, bundledAgenda = false) {
    const { id, name, permissions, network } = packageData.manifest;
    const notes = [];
    if (permissions.includes('calendar.read')) notes.push('It can read events from the active account’s calendar.');
    if (network.length) notes.push('It can connect to ' + network.join(', ') + '.');
    const replacing = Boolean(find(id));
    if ((notes.length || replacing) && !await confirm(replacing ? 'Replace ' + name + '?' : 'Install ' + name + '?',
      notes.join(' ') || 'The existing plugin data will be kept.', replacing ? 'Replace plugin' : 'Install plugin')) return;
    if (active?.id === id) close();
    await call('install_workspace_plugin', { package: packageData, bundledAgenda });
    await refresh();
    status.textContent = name + ' is installed.';
  }

  async function change(operation) {
    if (changing) return;
    changing = true;
    status.textContent = '';
    try { await operation(); }
    catch (error) { report(error); render(); }
    finally { changing = false; }
  }

  back.addEventListener('click', () => showMail(true));
  agendaDock.addEventListener('change', () => {
    localStorage.setItem(agendaDockKey, agendaDock.checked ? '1' : '0');
    syncAgendaDock();
  });
  wide.addEventListener('change', syncAgendaDock);
  $('extensions-close').addEventListener('click', () => { if (!changing) manager.close(); });
  manager.addEventListener('cancel', event => { if (changing) event.preventDefault(); });
  $('extension-import').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    void change(async () => {
      if (file.size > pluginFileLimit) throw new Error('Choose a plugin file under 600 KB.');
      await install(parsePlugin(await file.text()));
    });
  });
  $('install-agenda').addEventListener('click', () => void change(async () => {
    const html = await (native ? call('bundled_agenda') : fetch('./plugins/agenda.html').then(response => {
      if (!response.ok) throw new Error('The bundled Agenda plugin could not be loaded.');
      return response.text();
    }));
    await install(parsePlugin(JSON.stringify({ manifest: { id: 'agenda', name: 'Agenda', api: 1,
      description: 'Calendar events and due tasks for the next seven days.', commands: [{ id: 'new-task', title: 'Add an agenda task' }] }, html })), true);
  }));

  list.addEventListener('change', event => {
    const input = event.target;
    const entry = input.closest('[data-plugin]');
    if (!entry) return;
    const id = entry.dataset.plugin;
    void change(async () => {
      if (input.dataset.extensionOp === 'pinned') setPreference(id, { pinned: input.checked });
      else if (input.dataset.extensionOp === 'placement') {
        setPreference(id, { placement: input.value });
        if (active?.id === id && active.placement !== 'dock') {
          active.placement = placement(id);
          applyPlacement();
        }
      } else if (input.dataset.extensionOp === 'enabled') {
        if (id === 'calendar') setPreference(id, { enabled: input.checked });
        else await call('enable_workspace_plugin', { id, enabled: input.checked });
      }
      await refresh();
    });
  });

  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-extension-op]');
    const id = button?.closest('[data-plugin]')?.dataset.plugin;
    if (!id || changing) return;
    if (button.dataset.extensionOp === 'open') void open(id).catch(error => notify(errorMessage(error)));
    if (button.dataset.extensionOp === 'remove') void change(async () => {
      if (!await confirm('Remove ' + find(id).manifest.name + '?', 'This removes the plugin and its local data.', 'Remove plugin')) return;
      await call('remove_workspace_plugin', { id });
      delete preferences[id];
      localStorage.setItem(preferencesKey, JSON.stringify(preferences));
      await refresh();
    });
  });

  $('extension-css-form').addEventListener('submit', event => {
    event.preventDefault();
    const css = $('extension-css').value;
    if (new TextEncoder().encode(css).length > 65_536) { status.textContent = 'Workspace CSS exceeds 64 KB.'; return; }
    try {
      localStorage.setItem(cssKey, css);
      applyCss(css);
      status.textContent = 'Workspace CSS saved.';
    } catch (error) { report(error); }
  });
  $('extension-css-reset').addEventListener('click', () => {
    $('extension-css').value = '';
    localStorage.removeItem(cssKey);
    applyCss('');
    status.textContent = 'Default styles restored.';
  });

  applyCss(localStorage.getItem(cssKey) || '');
  render();
  void refresh().catch(error => notify(errorMessage(error)));

  return {
    showManager, open, close, showMail, toggleAgenda,
    accountChanged() {
      accountReady = true;
      syncAgendaDock();
    },
    isOpen: () => Boolean(active && active.placement !== 'dock'),
    isAgendaOpen: () => Boolean(active?.id === 'agenda' && active.placement !== 'dock'),
    commands: () => records().filter(entry => entry.enabled).flatMap(({ manifest }) => [
      { title: 'Open ' + manifest.name, glyph: manifest.id === 'calendar' ? 'calendar' : 'extensions',
        action: 'extension-open', section: 'Plugins',
        keywords: manifest.id === 'calendar' ? 'caldav google events schedule agenda' : manifest.description, value: manifest.id },
      ...manifest.commands.map(command => ({ title: command.title, glyph: 'extensions', action: 'extension-command',
        value: manifest.id + ':' + command.id, section: manifest.name })),
    ]),
  };
}
