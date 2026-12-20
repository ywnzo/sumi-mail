import { call } from './api.js';
import { icon } from './icons.js';
import { $, escape } from './render.js';
import { addDays, dayDate, dayKey, eventSpan, icalUTC, monthGrid, shiftEventToDay } from './calendar-dates.js';
import { holidayCalendars, holidaysInRange } from './holidays.js';
import { readCalendarMeta, readCalendarMonth, writeCalendarMeta, writeCalendarMonth } from './schedule-cache.js';

const monthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const shortDateLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const localTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const pad = value => String(value).padStart(2, '0');
const timeKey = date => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const timeSlots = Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15)}`);

export function createCalendar({ confirm, errorMessage, onStateChange }) {
  const dialog = $('calendar');
  const connection = $('calendar-connection');
  const view = $('calendar-view');
  const picker = $('calendar-picker');
  const pickerTrigger = $('calendar-picker-trigger');
  const pickerList = $('calendar-picker-list');
  const holidayList = $('calendar-holiday-list');
  const accountsList = $('calendar-accounts');
  const eventDialog = $('calendar-event');
  const eventForm = $('calendar-event-form');
  const menu = $('calendar-menu');
  const datePicker = $('event-date-picker');
  const timePicker = $('event-time-picker');
  const days = $('calendar-days');
  const agenda = $('calendar-agenda');
  const status = $('calendar-status');
  let account;
  let connections = [];
  let editingConnectionId = null;
  let month;
  let day;
  let calendars = [];
  let selectedUrls = new Set();
  let selectedHolidays = new Set();
  let events = [];
  let editing;
  let editingSeries = false;
  let draggedIndex = null;
  let datePickerTarget = 'start';
  let datePickerMonth = new Date();
  let timePickerTarget = 'start';
  let schedule = { allDay: false, startDate: '', startTime: '09:00', endDate: '', endTime: '10:00' };
  let revision = 0;
  let loadedRange = "";
  let connecting = false;
  let saving = false;

  const holidayStorageKey = 'sumi.calendar.holidays';
  function selectionKey() { return account ? `sumi.calendar.selected.${account.id}` : ''; }
  function calendarKey(item) { return `${item.connectionId || ''}::${item.url}`; }

  function loadHolidaySelection() {
    try {
      const saved = JSON.parse(localStorage.getItem(holidayStorageKey) || '[]');
      const valid = new Set(holidayCalendars.map(item => item.id));
      selectedHolidays = new Set(Array.isArray(saved) ? saved.filter(id => valid.has(id)) : []);
    } catch {
      selectedHolidays = new Set();
    }
  }

  function saveHolidaySelection() {
    localStorage.setItem(holidayStorageKey, JSON.stringify([...selectedHolidays]));
  }

  function selectedCalendars() {
    return calendars.filter(item => selectedUrls.has(calendarKey(item)));
  }

  function targetCalendar(event) {
    if (event?.holiday) return null;
    if (event?.calendarUrl) {
      return calendars.find(item => item.url === event.calendarUrl && (!event.connectionId || item.connectionId === event.connectionId));
    }
    return selectedCalendars().find(item => item.writable) || calendars.find(item => item.writable) || selectedCalendars()[0] || calendars[0];
  }

  function saveSelection() {
    const key = selectionKey();
    if (key) localStorage.setItem(key, JSON.stringify([...selectedUrls]));
  }

  function renderPicker() {
    const multiAccount = connections.length > 1;
    pickerList.innerHTML = calendars.map(item => {
      const key = calendarKey(item);
      const subtitle = multiAccount && item.accountLabel ? ` <small>${escape(item.accountLabel)}</small>` : '';
      return `<label>
        <input type="checkbox" data-cal-key="${escape(key)}" ${selectedUrls.has(key) ? 'checked' : ''}>
        <span>${escape(item.name)}${subtitle}</span></label>`;
    }).join('') || '<p class="calendar-picker-empty">No calendars connected.</p>';
    holidayList.innerHTML = holidayCalendars.map(item => `<label>
      <input type="checkbox" data-holiday-id="${escape(item.id)}" ${selectedHolidays.has(item.id) ? 'checked' : ''}>
      <span>${escape(item.name)}</span></label>`).join('');
    $('calendar-picker-footer').hidden = account?.id === 'demo';
    pickerTrigger.hidden = false;
  }

  function eventsOn(date) {
    const beginning = dayDate(dayKey(date));
    const end = addDays(beginning, 1);
    return events.filter(event => event.span.start < end && event.span.end > beginning);
  }

  function canMoveEvent(event) {
    const col = targetCalendar(event);
    return Boolean(col?.writable && event?.etag && !event.recurring && !event.holiday);
  }

  function eventButtons(items, showTime, draggable = false) {
    return items.map(event => `<button type="button" class="calendar-event${event.holiday ? ' calendar-event-holiday' : ''}" data-event="${event.index}"${draggable && canMoveEvent(event) ? ' draggable="true"' : ''}>
      ${showTime ? `<small>${event.allDay ? 'All day' : escape(localTime.format(event.span.start))}</small>` : ''}
      <span>${escape(event.title || 'Untitled event')}</span></button>`).join('');
  }

  function render() {
    const now = new Date();
    $('calendar-month').textContent = monthName.format(month);
    $('calendar-today').hidden = month.getFullYear() === now.getFullYear()
      && month.getMonth() === now.getMonth() && day === dayKey(now);
    $('calendar-new').disabled = !targetCalendar()?.writable;
    days.innerHTML = monthGrid(month).map(date => {
      const key = dayKey(date);
      const items = eventsOn(date);
      return `<div class="calendar-day" data-day-cell="${key}" ${date.getMonth() !== month.getMonth() ? 'data-outside' : ''}>
        <button type="button" class="calendar-date" data-day="${key}" aria-label="${escape(longDate.format(date))}"
          aria-pressed="${key === day}" ${key === dayKey(now) ? 'aria-current="date"' : ''}>${date.getDate()}</button>
        ${eventButtons(items.slice(0, 2), false, true)}
        ${items.length > 2 ? `<button type="button" class="calendar-more" data-day="${key}">+${items.length - 2} more</button>` : ''}
      </div>`;
    }).join('');
    $('calendar-agenda-title').textContent = longDate.format(dayDate(day));
    agenda.innerHTML = eventButtons(eventsOn(dayDate(day)), true, false) || '<p>No events scheduled.</p>';
  }

  async function load() {
    const current = ++revision;
    if (view.hidden) return;
    const active = selectedCalendars();
    const grid = monthGrid(month);
    const startDate = addDays(grid[0], -1);
    const endDate = addDays(grid.at(-1), 2);
    const start = icalUTC(startDate);
    const end = icalUTC(endDate);
    const holidayIds = [...selectedHolidays];
    const serverRangeKey = JSON.stringify({ keys: active.map(calendarKey), start, end });
    const range = JSON.stringify({ account: account.id, keys: active.map(calendarKey), holidayIds, start, end });
    const holidayEvents = holidayIds.flatMap(id =>
      holidaysInRange(id, startDate, endDate).map(item => ({ ...item, span: eventSpan(item) })));
    const buildEvents = items => items
      .filter(event => Number.isFinite(+event.span.start))
      .sort((a, b) => a.span.start - b.span.start)
      .map((event, index) => ({ ...event, index }));

    if (!active.length) {
      loadedRange = range;
      events = buildEvents(holidayEvents);
      render();
      status.textContent = '';
      return;
    }

    const cachedRaw = readCalendarMonth(account.id, serverRangeKey);
    if (cachedRaw) {
      const cachedEvents = cachedRaw.map(item => ({ ...item, span: eventSpan(item) }));
      events = buildEvents([...cachedEvents, ...holidayEvents]);
    } else if (loadedRange !== range) {
      events = buildEvents(holidayEvents);
    }
    render();

    const refreshButton = $('calendar-refresh');
    refreshButton.setAttribute('aria-busy', 'true');
    status.textContent = '';
    try {
      const settled = await Promise.allSettled(active.map(async col => {
        const result = await call('calendar_events', { account: col.connectionId, calendar: col.url, start, end });
        return result.map(item => ({ ...item, connectionId: col.connectionId, calendarUrl: col.url }));
      }));
      if (current !== revision || !dialog.open) return;
      const freshRaw = [];
      let failed;
      for (const entry of settled) {
        if (entry.status === 'fulfilled') freshRaw.push(...entry.value);
        else failed ??= entry.reason;
      }
      if (freshRaw.length || !failed) {
        writeCalendarMonth(account.id, serverRangeKey, freshRaw);
        loadedRange = range;
        const freshEvents = freshRaw.map(item => ({ ...item, span: eventSpan(item) }));
        events = buildEvents([...freshEvents, ...holidayEvents]);
        render();
      }
      status.textContent = !freshRaw.length && failed ? errorMessage(failed) : '';
    } finally {
      if (current === revision) refreshButton.setAttribute('aria-busy', 'false');
    }
  }

  function applyCalendars(items, shouldLoad = true) {
    calendars = items;
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(selectionKey()) || '[]'); } catch { saved = []; }
    const valid = new Set(calendars.map(calendarKey));
    const restored = Array.isArray(saved) ? saved.filter(key => valid.has(key)) : [];
    selectedUrls = new Set(restored.length ? restored : calendars.map(calendarKey));
    renderPicker();
    view.hidden = false;
    connection.hidden = true;
    $('calendar-refresh').disabled = false;
    if (shouldLoad) void load();
  }

  async function refreshAllCalendars(silentIfCached = false) {
    connections = await call('list_calendar_accounts', { account: account.id });
    if (!connections.length) {
      calendars = [];
      writeCalendarMeta(account.id, { connections: [], calendars: [] });
      renderPicker();
      if (selectedHolidays.size) {
        view.hidden = false;
        connection.hidden = true;
        $('calendar-refresh').disabled = false;
        void load();
      } else {
        showConnection('new');
      }
      return;
    }
    const settled = await Promise.allSettled(connections.map(async conn => {
      const list = await call('list_calendars', { account: conn.id });
      const label = conn.username || conn.server;
      return list.map(cal => ({ ...cal, connectionId: conn.id, accountLabel: label }));
    }));
    const merged = [];
    let failed;
    for (const entry of settled) {
      if (entry.status === 'fulfilled') merged.push(...entry.value);
      else failed ??= entry.reason;
    }
    if (!merged.length && failed) {
      if (silentIfCached && calendars.length) return;
      throw failed;
    }
    writeCalendarMeta(account.id, { connections, calendars: merged });
    applyCalendars(merged);
  }

  function renderConnectedAccounts() {
    accountsList.hidden = !connections.length;
    $('calendar-accounts-bar').hidden = !connections.length;
    accountsList.innerHTML = connections.map(conn => {
      const label = conn.username || conn.server || account.email;
      const detail = conn.google ? 'Google Calendar' : conn.server;
      return `<div class="calendar-account-row">
        <div><strong>${escape(label)}</strong><small>${escape(detail)}</small></div>
        <div class="calendar-controls">
          <button type="button" class="event-ghost-btn" data-edit-conn="${escape(conn.id)}">Edit</button>
          <button type="button" class="event-ghost-btn event-delete-btn" data-remove-conn="${escape(conn.id)}">Remove</button>
        </div>
      </div>`;
    }).join('');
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

  function populateConnectionForm(connId) {
    editingConnectionId = connId;
    const existing = connections.find(c => c.id === connId);
    const fieldsVisible = connId !== null;
    $('calendar-connection-fields').hidden = !fieldsVisible;
    if (!fieldsVisible) return;
    connection.reset();
    const google = existing ? existing.google : /@(gmail|googlemail)\.com$/i.test(account.email);
    connection.elements.provider.value = google ? 'google' : 'basic';
    connection.elements.server.value = existing?.google ? '' : existing?.server || '';
    connection.elements.username.value = existing ? existing.username : (connections.length ? '' : account.email);
    connection.elements.googleEmail.value = existing?.google ? existing.username : (connections.length ? '' : account.email);
    connection.elements.useMailPassword.checked = existing?.useMailPassword ?? false;
    $('calendar-disconnect').hidden = !existing;
    $('calendar-connect-submit').textContent = existing ? 'Save connection' : 'Connect calendar';
    connectionMode();
  }

  function showConnection(targetId = null) {
    revision++;
    connection.hidden = false;
    view.hidden = true;
    $('calendar-account').textContent = connections.length ? 'Calendar accounts' : account.email;
    $('calendar-back-view').hidden = !(calendars.length || selectedHolidays.size);
    $('calendar-refresh').disabled = true;
    renderConnectedAccounts();
    populateConnectionForm(targetId ?? (connections.length ? null : 'new'));
  }

  async function open(nextAccount) {
    if (dialog.open) return;
    account = nextAccount;
    connections = [];
    editingConnectionId = null;
    const current = ++revision;
    month = new Date();
    day = dayKey(month);
    events = [];
    calendars = [];
    loadHolidaySelection();
    connection.hidden = true;
    view.hidden = true;
    $('calendar-refresh').disabled = true;
    $('calendar-settings').hidden = account.id === 'demo';
    dialog.show();
    onStateChange?.(true);
    status.textContent = '';
    const cachedMeta = readCalendarMeta(account.id);
    const hasCached = Boolean(cachedMeta?.calendars?.length);
    if (hasCached) {
      connections = cachedMeta.connections;
      applyCalendars(cachedMeta.calendars);
    }
    try {
      await refreshAllCalendars(hasCached);
      if (current !== revision || !dialog.open) return;
    } catch (error) {
      if (dialog.open && current === revision) {
        if (!hasCached) showConnection('new');
        status.textContent = errorMessage(error);
      }
    }
  }

  function chooseMonth(offset) {
    month = new Date(month.getFullYear(), month.getMonth() + offset, 1);
    day = dayKey(month);
    void load();
  }

  function formatTimeLabel(hhmm) {
    const [hours, minutes] = hhmm.split(':').map(Number);
    const sample = new Date(2026, 0, 1, hours || 0, minutes || 0);
    return localTime.format(sample);
  }

  function renderScheduleControls() {
    eventForm.elements.allDay.checked = schedule.allDay;
    $('event-start-date').textContent = shortDateLabel.format(dayDate(schedule.startDate));
    $('event-end-date').textContent = shortDateLabel.format(dayDate(schedule.endDate));
    $('event-start-time').textContent = formatTimeLabel(schedule.startTime);
    $('event-end-time').textContent = formatTimeLabel(schedule.endTime);
    $('event-start-time').hidden = schedule.allDay;
    $('event-end-time').hidden = schedule.allDay;
  }

  function setEventMode(allDay, start, end) {
    schedule = {
      allDay,
      startDate: dayKey(start),
      startTime: timeKey(start),
      endDate: dayKey(end),
      endTime: timeKey(end),
    };
    renderScheduleControls();
  }

  function positionPopover(popover, anchor) {
    const rect = anchor.getBoundingClientRect();
    popover.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - popover.offsetWidth - 8))}px`;
    const spaceBelow = innerHeight - rect.bottom - 12;
    const top = spaceBelow >= popover.offsetHeight || spaceBelow >= 180
      ? rect.bottom + 6
      : Math.max(8, rect.top - popover.offsetHeight - 6);
    popover.style.top = `${top}px`;
  }

  function renderDatePicker() {
    $('event-date-month').textContent = monthName.format(datePickerMonth);
    const currentKey = datePickerTarget === 'start' ? schedule.startDate : schedule.endDate;
    const today = dayKey(new Date());
    $('event-date-grid').innerHTML = monthGrid(datePickerMonth).map(date => {
      const key = dayKey(date);
      return `<button type="button" class="event-date-cell" data-pick-date="${key}"
        ${date.getMonth() !== datePickerMonth.getMonth() ? 'data-outside' : ''}
        ${key === today ? 'aria-current="date"' : ''}
        aria-pressed="${key === currentKey}">${date.getDate()}</button>`;
    }).join('');
  }

  function openDatePicker(target, trigger) {
    if (trigger.disabled) return;
    datePickerTarget = target;
    datePickerMonth = dayDate(target === 'start' ? schedule.startDate : schedule.endDate);
    renderDatePicker();
    if (!datePicker.matches(':popover-open')) datePicker.showPopover();
    positionPopover(datePicker, trigger);
  }

  function openTimePicker(target, trigger) {
    if (trigger.disabled) return;
    timePickerTarget = target;
    const selected = target === 'start' ? schedule.startTime : schedule.endTime;
    const slots = timeSlots.includes(selected) ? timeSlots : [...timeSlots, selected].sort();
    timePicker.innerHTML = slots.map(slot => `<button type="button" role="option" data-pick-time="${slot}"
      aria-selected="${slot === selected}">${escape(formatTimeLabel(slot))}</button>`).join('');
    if (!timePicker.matches(':popover-open')) timePicker.showPopover();
    positionPopover(timePicker, trigger);
    timePicker.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' });
  }

  function ensureValidEnd() {
    if (schedule.allDay) {
      if (schedule.endDate < schedule.startDate) schedule.endDate = schedule.startDate;
      return;
    }
    const start = new Date(`${schedule.startDate}T${schedule.startTime}`);
    const end = new Date(`${schedule.endDate}T${schedule.endTime}`);
    if (end <= start) {
      const next = new Date(+start + 3_600_000);
      schedule.endDate = dayKey(next);
      schedule.endTime = timeKey(next);
    }
  }

  function showEvent(event, series = false) {
    editing = event;
    editingSeries = series;
    const col = targetCalendar(event);
    const readOnly = !col?.writable || Boolean(event && (!event.etag || event.recurring && !series));
    const start = event ? event.span.start : new Date(`${day}T09:00`);
    const end = event ? (event.allDay ? addDays(event.span.end, -1) : event.span.end)
      : new Date(+start + 3_600_000);
    setEventMode(event?.allDay ?? false, start, end);
    $('calendar-event-title').textContent = series ? 'Edit series' : event ? (readOnly ? 'Event details' : 'Edit event') : 'New event';
    eventForm.elements.title.value = event?.title || '';
    eventForm.elements.location.value = event?.location || '';
    eventForm.elements.description.value = event?.description || '';
    eventForm.elements.repeat.value = series ? '' : 'none';
    for (const control of eventForm.querySelectorAll('input, select, textarea, .picker-pill')) control.disabled = readOnly;
    $('calendar-edit-series').hidden = !event?.recurring || series || !col?.writable || !event.etag;
    $('calendar-event-delete').hidden = !event || readOnly;
    eventForm.querySelector('[type=submit]').hidden = readOnly;
    $('calendar-event-status').textContent = event?.recurring ? 'This occurrence is part of a recurring series.' : '';
    if (!eventDialog.open) eventDialog.showModal();
  }

  function openContextMenu(clientX, clientY, items) {
    if (!items.length) return;
    menu.innerHTML = items.map((item, i) => item === 'separator'
      ? '<div class="message-menu-separator" role="separator"></div>'
      : `<button type="button" role="menuitem" data-menu-index="${i}">${icon(item.glyph)}<span>${escape(item.label)}</span></button>`).join('');
    menu._items = items;
    if (!menu.matches(':popover-open')) menu.showPopover();
    menu.style.left = `${Math.max(8, Math.min(clientX, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(clientY, innerHeight - menu.offsetHeight - 8))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  }

  menu.addEventListener('click', event => {
    const button = event.target.closest('button[data-menu-index]');
    if (!button) return;
    const item = menu._items?.[Number(button.dataset.menuIndex)];
    if (menu.matches(':popover-open')) menu.hidePopover();
    item?.run();
  });

  $('calendar-close')?.addEventListener('click', () => { if (!connecting) dialog.close(); });
  dialog.addEventListener('close', () => onStateChange?.(false));
  dialog.addEventListener('cancel', event => { if (connecting) event.preventDefault(); });
  dialog.addEventListener('close', () => { revision++; });
  $('calendar-settings').addEventListener('click', () => {
    if (connecting) return;
    status.textContent = '';
    if (connection.hidden) showConnection();
    else if (calendars.length || selectedHolidays.size) {
      view.hidden = false;
      connection.hidden = true;
      $('calendar-refresh').disabled = false;
      void load();
    }
  });
  $('calendar-back-view').addEventListener('click', () => {
    if (connecting) return;
    status.textContent = '';
    view.hidden = false;
    connection.hidden = true;
    $('calendar-refresh').disabled = false;
    void load();
  });
  $('calendar-add-account').addEventListener('click', () => {
    status.textContent = '';
    populateConnectionForm('new');
  });
  $('calendar-picker-add').addEventListener('click', () => {
    if (picker.matches(':popover-open')) picker.hidePopover();
    status.textContent = '';
    showConnection('new');
  });
  accountsList.addEventListener('click', async event => {
    const editBtn = event.target.closest('[data-edit-conn]');
    if (editBtn) {
      status.textContent = '';
      populateConnectionForm(editBtn.dataset.editConn);
      return;
    }
    const removeBtn = event.target.closest('[data-remove-conn]');
    if (!removeBtn || connecting) return;
    const id = removeBtn.dataset.removeConn;
    if (!await confirm('Disconnect calendar account?', 'The calendar stays on your server.', 'Disconnect')) return;
    try {
      await call('disconnect_calendar', { account: id });
      status.textContent = '';
      connections = await call('list_calendar_accounts', { account: account.id });
      if (connections.length) {
        renderConnectedAccounts();
        populateConnectionForm(null);
      } else {
        calendars = [];
        showConnection('new');
      }
    } catch (error) { status.textContent = errorMessage(error); }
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
  picker.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    const rect = pickerTrigger.getBoundingClientRect();
    picker.style.right = `${Math.max(8, innerWidth - rect.right)}px`;
    picker.style.top = `${rect.bottom + 5}px`;
  });
  pickerList.addEventListener('change', event => {
    const input = event.target.closest('input[data-cal-key]');
    if (!input) return;
    if (input.checked) selectedUrls.add(input.dataset.calKey);
    else selectedUrls.delete(input.dataset.calKey);
    saveSelection();
    void load();
  });
  holidayList.addEventListener('change', event => {
    const input = event.target.closest('input[data-holiday-id]');
    if (!input) return;
    if (input.checked) selectedHolidays.add(input.dataset.holidayId);
    else selectedHolidays.delete(input.dataset.holidayId);
    saveHolidaySelection();
    void load();
  });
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

  view.addEventListener('contextmenu', event => {
    const button = event.target.closest('[data-event]');
    if (button) {
      const target = events[Number(button.dataset.event)];
      if (!target) return;
      event.preventDefault();
      const col = targetCalendar(target);
      const editable = Boolean(col?.writable && target.etag && !target.recurring);
      const items = [
        { label: editable ? 'Edit event' : 'View details', glyph: 'compose', run: () => showEvent(target) },
      ];
      if (target.recurring && col?.writable && target.etag) {
        items.push({
          label: 'Edit series',
          glyph: 'calendar',
          run: async () => {
            try {
              const master = await call('calendar_event_series', { account: account.id, calendar: col.url, resource: target.resource, etag: target.etag });
              showEvent({ ...master, calendarUrl: col.url, span: eventSpan(master) }, true);
            } catch (error) { status.textContent = errorMessage(error); }
          },
        });
      }
      if (editable) {
        items.push('separator', {
          label: 'Delete event',
          glyph: 'trash',
          run: async () => {
            if (!await confirm('Delete event?', 'This removes the event from the CalDAV calendar.', 'Delete event')) return;
            editing = target;
            editingSeries = false;
            void write('delete_calendar_event', { resource: target.resource, etag: target.etag, series: false });
          },
        });
      }
      openContextMenu(event.clientX, event.clientY, items);
      return;
    }
    const cell = event.target.closest('[data-day-cell]');
    if (!cell) return;
    event.preventDefault();
    const targetDay = cell.dataset.dayCell;
    const items = [];
    if (targetCalendar()?.writable) {
      items.push({ label: 'New event on this day', glyph: 'plus', run: () => { day = targetDay; render(); showEvent(); } });
    }
    if (targetDay !== day) {
      items.push({ label: 'Select day', glyph: 'calendar', run: () => { day = targetDay; render(); } });
    }
    const todayKey = dayKey(new Date());
    if (day !== todayKey) {
      items.push({ label: 'Jump to today', glyph: 'refresh', run: () => { month = new Date(); day = todayKey; void load(); } });
    }
    openContextMenu(event.clientX, event.clientY, items);
  });

  days.addEventListener('dragstart', event => {
    const button = event.target.closest('button.calendar-event[draggable="true"]');
    if (!button) return;
    draggedIndex = Number(button.dataset.event);
    button.classList.add('is-dragging');
    event.dataTransfer?.setData('text/plain', String(draggedIndex));
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  });

  days.addEventListener('dragend', () => {
    draggedIndex = null;
    for (const el of days.querySelectorAll('.is-dragging')) el.classList.remove('is-dragging');
    for (const el of days.querySelectorAll('[data-drop-target]')) delete el.dataset.dropTarget;
  });

  days.addEventListener('dragover', event => {
    if (draggedIndex == null) return;
    const cell = event.target.closest('[data-day-cell]');
    if (!cell) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    for (const el of days.querySelectorAll('[data-drop-target]')) {
      if (el !== cell) delete el.dataset.dropTarget;
    }
    cell.dataset.dropTarget = '';
  });

  days.addEventListener('dragleave', event => {
    const cell = event.target.closest('[data-day-cell]');
    if (cell && !cell.contains(event.relatedTarget)) delete cell.dataset.dropTarget;
  });

  days.addEventListener('drop', event => {
    if (draggedIndex == null) return;
    const cell = event.target.closest('[data-day-cell]');
    const index = draggedIndex;
    draggedIndex = null;
    for (const el of days.querySelectorAll('[data-drop-target]')) delete el.dataset.dropTarget;
    if (!cell) return;
    event.preventDefault();
    const target = events[index];
    const targetDay = cell.dataset.dayCell;
    const shifted = shiftEventToDay(target, targetDay);
    if (!shifted) return;
    day = targetDay;
    render();
    showEvent(shifted);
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
      const args = { account: account.id, connectionId: editingConnectionId || 'new' };
      if (google) {
        await call('connect_google_calendar', {
          ...args,
          email: fields.googleEmail.value.trim(),
          clientId: fields.clientId.value.trim(),
          clientSecret: fields.clientSecret.value,
        });
      } else {
        await call('connect_calendar', {
          ...args,
          settings: {
            server: fields.server.value,
            username: fields.username.value,
            useMailPassword: fields.useMailPassword.checked,
          },
          password: fields.password.value,
        });
      }
      await refreshAllCalendars();
      status.textContent = '';
    } catch (error) { status.textContent = errorMessage(error); }
    finally {
      connecting = false;
      submit.disabled = false;
      fields.password.value = '';
      fields.clientSecret.value = '';
    }
  });

  $('calendar-disconnect').addEventListener('click', async () => {
    if (connecting || !editingConnectionId || editingConnectionId === 'new') return;
    if (!await confirm('Disconnect calendar?', 'The calendar stays on your server.', 'Disconnect')) return;
    try {
      await call('disconnect_calendar', { account: editingConnectionId });
      status.textContent = '';
      await refreshAllCalendars();
    } catch (error) { status.textContent = errorMessage(error); }
  });

  $('calendar-event-close').addEventListener('click', () => { if (!saving) eventDialog.close(); });
  eventDialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  eventForm.elements.allDay.addEventListener('change', () => {
    schedule.allDay = eventForm.elements.allDay.checked;
    ensureValidEnd();
    renderScheduleControls();
  });
  eventForm.addEventListener('click', event => {
    const dateBtn = event.target.closest('[data-date-target]');
    if (dateBtn) return openDatePicker(dateBtn.dataset.dateTarget, dateBtn);
    const timeBtn = event.target.closest('[data-time-target]');
    if (timeBtn) return openTimePicker(timeBtn.dataset.timeTarget, timeBtn);
  });
  $('event-date-prev').addEventListener('click', () => {
    datePickerMonth = new Date(datePickerMonth.getFullYear(), datePickerMonth.getMonth() - 1, 1);
    renderDatePicker();
  });
  $('event-date-next').addEventListener('click', () => {
    datePickerMonth = new Date(datePickerMonth.getFullYear(), datePickerMonth.getMonth() + 1, 1);
    renderDatePicker();
  });
  $('event-date-grid').addEventListener('click', event => {
    const cell = event.target.closest('[data-pick-date]');
    if (!cell) return;
    if (datePickerTarget === 'start') {
      const prevStart = dayDate(schedule.startDate);
      const prevEnd = dayDate(schedule.endDate);
      const spanDays = Math.max(0, Math.round((prevEnd - prevStart) / 86_400_000));
      schedule.startDate = cell.dataset.pickDate;
      schedule.endDate = dayKey(addDays(dayDate(schedule.startDate), spanDays));
    } else {
      schedule.endDate = cell.dataset.pickDate;
    }
    ensureValidEnd();
    renderScheduleControls();
    if (datePicker.matches(':popover-open')) datePicker.hidePopover();
  });
  timePicker.addEventListener('click', event => {
    const option = event.target.closest('[data-pick-time]');
    if (!option) return;
    if (timePickerTarget === 'start') schedule.startTime = option.dataset.pickTime;
    else schedule.endTime = option.dataset.pickTime;
    ensureValidEnd();
    renderScheduleControls();
    if (timePicker.matches(':popover-open')) timePicker.hidePopover();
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
      const col = targetCalendar(editing);
      if (!col) return;
      await call(operation, { account: col.connectionId, calendar: col.url, ...event });
      eventDialog.close();
      await load();
    } catch (error) { $('calendar-event-status').textContent = errorMessage(error); }
    finally { saving = false; submit.disabled = false; remove.disabled = false; }
  }

  eventForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!targetCalendar(editing)?.writable || editing?.recurring && !editingSeries) return;
    const fields = eventForm.elements;
    const allDay = schedule.allDay;
    const start = allDay ? schedule.startDate.replaceAll('-', '') : icalUTC(new Date(`${schedule.startDate}T${schedule.startTime}`));
    const end = allDay ? dayKey(addDays(dayDate(schedule.endDate), 1)).replaceAll('-', '') : icalUTC(new Date(`${schedule.endDate}T${schedule.endTime}`));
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
      const col = targetCalendar(editing);
      if (!col) return;
      const master = await call('calendar_event_series', { account: col.connectionId, calendar: col.url,
        resource: editing.resource, etag: editing.etag });
      if (eventDialog.open) showEvent({ ...master, connectionId: col.connectionId, calendarUrl: col.url, span: eventSpan(master) }, true);
    } catch (error) { $('calendar-event-status').textContent = errorMessage(error); }
    finally { button.disabled = false; }
  });

  $('calendar-event-delete').addEventListener('click', async () => {
    if (!editing || !await confirm(editingSeries ? 'Delete series?' : 'Delete event?',
      editingSeries ? 'This removes every occurrence of the series.' : 'This removes the event from the CalDAV calendar.',
      editingSeries ? 'Delete series' : 'Delete event')) return;
    void write('delete_calendar_event', { resource: editing.resource, etag: editing.etag, series: editingSeries });
  });
  return { open, close: () => { if (dialog.open && !connecting) dialog.close(); }, isOpen: () => dialog.open };
}
