import { call } from './api.js';
import { $, escape } from './render.js';
import { addDays, dayDate, dayKey, eventSpan, icalUTC, localInput, monthGrid } from './calendar-dates.js';

const monthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const localTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

export function createCalendar({ confirm, errorMessage }) {
  const dialog = $('calendar');
  const connection = $('calendar-connection');
  const view = $('calendar-view');
  const select = $('calendar-collection');
  const eventDialog = $('calendar-event');
  const eventForm = $('calendar-event-form');
  const days = $('calendar-days');
  const agenda = $('calendar-agenda');
  const status = $('calendar-status');
  let account;
  let settings;
  let month;
  let day;
  let calendars = [];
  let events = [];
  let editing;
  let editingSeries = false;
  let revision = 0;
  let loadedRange = "";
  let connecting = false;
  let saving = false;

  function calendar() { return calendars.find(item => item.url === select.value); }

  function eventsOn(date) {
    const beginning = dayDate(dayKey(date));
    const end = addDays(beginning, 1);
    return events.filter(event => event.span.start < end && event.span.end > beginning);
  }

  function eventButtons(items, showTime) {
    return items.map(event => `<button type="button" class="calendar-event" data-event="${event.index}">
      ${showTime ? `<small>${event.allDay ? 'All day' : escape(localTime.format(event.span.start))}</small>` : ''}
      <span>${escape(event.title || 'Untitled event')}</span></button>`).join('');
  }

  function render() {
    $('calendar-month').textContent = monthName.format(month);
    $('calendar-new').disabled = !calendar()?.writable;
    days.innerHTML = monthGrid(month).map(date => {
      const key = dayKey(date);
      const items = eventsOn(date);
      return `<div class="calendar-day" ${date.getMonth() !== month.getMonth() ? 'data-outside' : ''}>
        <button type="button" class="calendar-date" data-day="${key}" aria-label="${escape(longDate.format(date))}"
          aria-pressed="${key === day}" ${key === dayKey(new Date()) ? 'aria-current="date"' : ''}>${date.getDate()}</button>
        ${eventButtons(items.slice(0, 2), false)}
        ${items.length > 2 ? `<button type="button" class="calendar-more" data-day="${key}">+${items.length - 2} more</button>` : ''}
      </div>`;
    }).join('');
    $('calendar-agenda-title').textContent = longDate.format(dayDate(day));
    agenda.innerHTML = eventButtons(eventsOn(dayDate(day)), true) || '<p>No events scheduled.</p>';
  }

  async function load() {
    const current = ++revision;
    const collection = calendar();
    if (!collection || view.hidden) return;
    const grid = monthGrid(month);
    const args = { account: account.id, calendar: collection.url, start: icalUTC(addDays(grid[0], -1)), end: icalUTC(addDays(grid.at(-1), 2)) };
    const range = JSON.stringify(args);
    if (loadedRange !== range) events = [];
    render();
    status.textContent = 'Loading events…';
    try {
      const result = await call('calendar_events', args);
      if (current !== revision || !dialog.open) return;
      loadedRange = range;
      events = result.map(event => ({ ...event, span: eventSpan(event) }))
        .filter(event => Number.isFinite(+event.span.start)).sort((a, b) => a.span.start - b.span.start)
        .map((event, index) => ({ ...event, index }));
      render();
      status.textContent = '';
    } catch (error) {
      if (current === revision) status.textContent = errorMessage(error);
    }
  }

  function pickCalendars(items) {
    const selected = select.value;
    calendars = items;
    select.replaceChildren(...calendars.map(({ name, url }) => new Option(name, url)));
    if (calendars.some(item => item.url === selected)) select.value = selected;
    view.hidden = false;
    connection.hidden = true;
    $('calendar-refresh').disabled = false;
    void load();
  }

  function connectionMode() {
    const google = connection.elements.provider.value === 'google';
    $('calendar-basic').hidden = google;
    $('calendar-google').hidden = !google;
    connection.elements.server.required = !google;
    connection.elements.clientId.required = google;
    connection.elements.clientSecret.required = google;
    connection.elements.password.disabled = connection.elements.useMailPassword.checked;
  }

  function showConnection() {
    revision++;
    connection.hidden = false;
    view.hidden = true;
    $('calendar-account').textContent = account.email;
    $('calendar-refresh').disabled = true;
    $('calendar-disconnect').hidden = !settings;
    connection.reset();
    const google = settings ? settings.google : /@(gmail|googlemail)\.com$/i.test(account.email);
    connection.elements.provider.value = google ? 'google' : 'basic';
    connection.elements.server.value = settings?.google ? '' : settings?.server || '';
    connection.elements.username.value = settings?.username || account.email;
    connection.elements.useMailPassword.checked = settings?.useMailPassword ?? false;
    connectionMode();
  }

  async function open(nextAccount) {
    if (dialog.open) return;
    account = nextAccount;
    settings = undefined;
    const current = ++revision;
    month = new Date();
    day = dayKey(month);
    events = [];
    calendars = [];
    connection.hidden = true;
    view.hidden = true;
    $('calendar-refresh').disabled = true;
    $('calendar-settings').hidden = account.id === 'demo';
    dialog.showModal();
    status.textContent = 'Opening calendar…';
    try {
      settings = await call('calendar_settings', { account: account.id });
      if (current !== revision || !dialog.open) return;
      if (settings) {
        const items = await call('list_calendars', { account: account.id });
        if (current === revision && dialog.open) pickCalendars(items);
      }
      else { status.textContent = ''; showConnection(); }
    } catch (error) {
      if (dialog.open && current === revision) {
        showConnection();
        status.textContent = errorMessage(error);
      }
    }
  }

  function chooseMonth(offset) {
    month = new Date(month.getFullYear(), month.getMonth() + offset, 1);
    day = dayKey(month);
    void load();
  }

  function setEventMode(allDay, start, end) {
    eventForm.elements.allDay.checked = allDay;
    for (const [field, date] of [['start', start], ['end', end]]) {
      eventForm.elements[field].type = allDay ? 'date' : 'datetime-local';
      eventForm.elements[field].value = allDay ? dayKey(date) : localInput(date);
    }
  }

  function showEvent(event, series = false) {
    editing = event;
    editingSeries = series;
    const readOnly = !calendar()?.writable || Boolean(event && (!event.etag || event.recurring && !series));
    const start = event ? event.span.start : new Date(`${day}T09:00`);
    const end = event ? (event.allDay ? addDays(event.span.end, -1) : event.span.end)
      : new Date(+start + 3_600_000);
    setEventMode(event?.allDay ?? false, start, end);
    $('calendar-event-title').textContent = series ? 'Edit series' : event ? (readOnly ? 'Event details' : 'Edit event') : 'New event';
    eventForm.elements.title.value = event?.title || '';
    eventForm.elements.location.value = event?.location || '';
    eventForm.elements.description.value = event?.description || '';
    eventForm.elements.repeat.value = series ? '' : 'none';
    for (const control of eventForm.querySelectorAll('input, select, textarea')) control.disabled = readOnly;
    $('calendar-edit-series').hidden = !event?.recurring || series || !calendar()?.writable || !event.etag;
    $('calendar-event-delete').hidden = !event || readOnly;
    eventForm.querySelector('[type=submit]').hidden = readOnly;
    $('calendar-event-status').textContent = event?.recurring ? 'This occurrence is part of a recurring series.' : '';
    if (!eventDialog.open) eventDialog.showModal();
  }

  $('calendar-close').addEventListener('click', () => { if (!connecting) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (connecting) event.preventDefault(); });
  dialog.addEventListener('close', () => { revision++; });
  $('calendar-settings').addEventListener('click', () => {
    if (connecting) return;
    status.textContent = '';
    if (connection.hidden || !calendars.length) showConnection();
    else pickCalendars(calendars);
  });
  $('calendar-refresh').addEventListener('click', () => void load());
  setInterval(() => {
    if (dialog.open && !view.hidden && !eventDialog.open && !document.hidden) void load();
  }, 120_000);
  $('calendar-today').addEventListener('click', () => {
    month = new Date();
    day = dayKey(month);
    void load();
  });
  $('calendar-prev').addEventListener('click', () => chooseMonth(-1));
  $('calendar-next').addEventListener('click', () => chooseMonth(1));
  $('calendar-new').addEventListener('click', () => showEvent());
  select.addEventListener('change', () => void load());
  view.addEventListener('click', event => {
    const date = event.target.closest('[data-day]');
    const button = event.target.closest('[data-event]');
    if (date) {
      day = date.dataset.day;
      const focus = date.classList.contains('calendar-date');
      render();
      if (focus) days.querySelector(`.calendar-date[data-day="${day}"]`)?.focus({ preventScroll: true });
    } else if (button) showEvent(events[Number(button.dataset.event)]);
  });

  connection.elements.provider.addEventListener('change', connectionMode);
  connection.elements.useMailPassword.addEventListener('change', connectionMode);
  connection.addEventListener('submit', async event => {
    event.preventDefault();
    if (connecting) return;
    connecting = true;
    const submit = connection.querySelector('[type=submit]');
    submit.disabled = true;
    const fields = connection.elements;
    const google = fields.provider.value === 'google';
    status.textContent = google ? 'Finish Google sign-in in your browser…' : 'Connecting to the calendar server…';
    try {
      const args = { account: account.id };
      const result = google ? await call('connect_google_calendar', { ...args, clientId: fields.clientId.value.trim(), clientSecret: fields.clientSecret.value })
        : await call('connect_calendar', { ...args, settings: { server: fields.server.value, username: fields.username.value,
          useMailPassword: fields.useMailPassword.checked }, password: fields.password.value });
      settings = await call('calendar_settings', args);
      pickCalendars(result);
    } catch (error) { status.textContent = errorMessage(error); }
    finally {
      connecting = false;
      submit.disabled = false;
      fields.password.value = '';
      fields.clientSecret.value = '';
    }
  });

  $('calendar-disconnect').addEventListener('click', async () => {
    if (connecting || !await confirm('Disconnect calendar?', 'The calendar stays on your server.', 'Disconnect')) return;
    try {
      await call('disconnect_calendar', { account: account.id });
      calendars = [];
      settings = undefined;
      status.textContent = '';
      showConnection();
    } catch (error) { status.textContent = errorMessage(error); }
  });

  $('calendar-event-close').addEventListener('click', () => { if (!saving) eventDialog.close(); });
  eventDialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  eventForm.elements.allDay.addEventListener('change', () => {
    const { start, end, allDay } = eventForm.elements;
    const beginning = allDay.checked ? new Date(start.value) : new Date(`${start.value}T09:00`);
    const finish = allDay.checked ? new Date(end.value) : new Date(`${end.value}T10:00`);
    const base = dayDate(day);
    setEventMode(allDay.checked, Number.isFinite(+beginning) ? beginning : base,
      Number.isFinite(+finish) ? finish : base);
  });

  async function write(operation, event) {
    if (saving) return;
    saving = true;
    const submit = eventForm.querySelector('[type=submit]');
    const remove = $('calendar-event-delete');
    submit.disabled = true;
    remove.disabled = true;
    $('calendar-event-status').textContent = 'Updating calendar…';
    try {
      await call(operation, { account: account.id, calendar: calendar().url, ...event });
      eventDialog.close();
      await load();
    } catch (error) { $('calendar-event-status').textContent = errorMessage(error); }
    finally { saving = false; submit.disabled = false; remove.disabled = false; }
  }

  eventForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!calendar()?.writable || editing?.recurring && !editingSeries) return;
    const fields = eventForm.elements;
    const allDay = fields.allDay.checked;
    const start = allDay ? fields.start.value.replaceAll('-', '') : icalUTC(new Date(fields.start.value));
    const end = allDay ? dayKey(addDays(dayDate(fields.end.value), 1)).replaceAll('-', '') : icalUTC(new Date(fields.end.value));
    if (end <= start) {
      $('calendar-event-status').textContent = 'Choose an end after the start.';
      return;
    }
    void write('save_calendar_event', { event: { title: fields.title.value, location: fields.location.value,
      description: fields.description.value, start, end, allDay, series: editingSeries, repeat: fields.repeat.value || undefined, resource: editing?.resource, etag: editing?.etag } });
  });

  $('calendar-edit-series').addEventListener('click', async () => {
    const button = $('calendar-edit-series');
    if (!editing || button.disabled) return;
    button.disabled = true;
    try {
      const master = await call('calendar_event_series', { account: account.id, calendar: calendar().url,
        resource: editing.resource, etag: editing.etag });
      if (eventDialog.open) showEvent({ ...master, span: eventSpan(master) }, true);
    } catch (error) { $('calendar-event-status').textContent = errorMessage(error); }
    finally { button.disabled = false; }
  });

  $('calendar-event-delete').addEventListener('click', async () => {
    if (!editing || !await confirm(editingSeries ? 'Delete series?' : 'Delete event?',
      editingSeries ? 'This removes every occurrence of the series.' : 'This removes the event from the CalDAV calendar.',
      editingSeries ? 'Delete series' : 'Delete event')) return;
    void write('delete_calendar_event', { resource: editing.resource, etag: editing.etag, series: editingSeries });
  });
  return { open };
}
