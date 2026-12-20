import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const indexHtml = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const styleCss = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
const calendarJs = readFileSync(new URL('../src/calendar.js', import.meta.url), 'utf8');
const narrowBlocks = [...styleCss.matchAll(/@media \(max-width: 790px\)\s*\{[\s\S]*?\n\}/g)].map(m => m[0]).join('\n');

test('composer hides Cc and Bcc rows by default with a toggle button', () => {
  assert.match(indexHtml, /id="compose-cc-toggle"[^>]*aria-expanded="false"/);
  assert.match(indexHtml, /id="compose-cc-row"[^>]*\bhidden\b/);
  assert.match(indexHtml, /id="compose-bcc-row"[^>]*\bhidden\b/);
});

test('calendar sits below window chrome without a custom header or focus outline, while composer is full screen only when narrow', () => {
  assert.doesNotMatch(styleCss, /#composer,\s*#calendar\s*\{[^}]*width:\s*100vw/);
  const calendarMarkup = indexHtml.match(/<dialog id="calendar"[\s\S]*?<\/dialog>/)?.[0] ?? '';
  assert.doesNotMatch(calendarMarkup, /class="dialog-header"/);
  const calendarRule = styleCss.match(/#calendar\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(calendarRule, /top:\s*var\(--chrome-height/);
  assert.match(calendarRule, /outline:\s*none|outline:\s*0/);
  assert.match(narrowBlocks, /#composer\s*\{[^}]*width:\s*100vw[^}]*height:\s*100dvh/);
});

test('window chrome hosts a single compact Agenda/Calendar switch without full-width switch bars', () => {
  assert.doesNotMatch(indexHtml, /id="agenda-switch"|id="calendar-switch"/);
  const chrome = indexHtml.match(/<header class="window-chrome"[\s\S]*?<\/header>/)?.[0] ?? '';
  assert.match(chrome, /id="schedule-switch"[\s\S]*?data-action="switch-agenda"[\s\S]*?data-action="switch-calendar"/);
  assert.match(styleCss, /\.chrome-switch\s*\{[^}]*display:\s*none/);
  assert.match(narrowBlocks, /body\[data-schedule\]\s+\.chrome-switch\s*\{[^}]*display:\s*inline-flex/);
});

test('calendar uses a multi-calendar popover picker, zen single-row toolbar, and no loading events banner', () => {
  const calendarMarkup = indexHtml.match(/<dialog id="calendar"[\s\S]*?<\/dialog>/)?.[0] ?? '';
  assert.doesNotMatch(calendarMarkup, /<select id="calendar-collection"/);
  assert.match(calendarMarkup, /id="calendar-picker-trigger"[^>]*popovertarget="calendar-picker"/);
  assert.match(calendarMarkup, /id="calendar-picker"[^>]*\bpopover\b/);
  assert.doesNotMatch(calendarJs, /Loading events…/);
  assert.doesNotMatch(calendarJs, /Opening calendar…/);
});

test('narrow calendar uses compact grid cells and a flexible agenda list', () => {
  assert.match(narrowBlocks, /#calendar-days\s*\{[^}]*flex:\s*none/);
  assert.match(narrowBlocks, /\.calendar-day\s+\.calendar-event\s*\{[^}]*display:\s*none/);
  assert.match(narrowBlocks, /\.calendar-agenda\s*\{[^}]*flex:\s*1/);
});

test('calendar has a context menu, drag-and-drop between days, and custom date/time pickers in a zen event modal', () => {
  assert.match(indexHtml, /id="calendar-menu"[^>]*\bpopover\b[^>]*role="menu"/);
  const eventModal = indexHtml.match(/<dialog id="calendar-event"[\s\S]*?<\/dialog>/)?.[0] ?? '';
  assert.doesNotMatch(eventModal, /type="datetime-local"/);
  assert.match(eventModal, /id="event-start-date"/);
  assert.match(eventModal, /id="event-start-time"/);
  assert.match(eventModal, /id="event-end-date"/);
  assert.match(eventModal, /id="event-end-time"/);
  assert.match(eventModal, /id="event-date-picker"[^>]*\bpopover\b/);
  assert.match(eventModal, /id="event-time-picker"[^>]*\bpopover\b/);
  assert.match(calendarJs, /contextmenu/);
  assert.match(calendarJs, /dragstart/);
  assert.match(calendarJs, /shiftEventToDay/);
});

test('calendar supports adding multiple calendar accounts and toggling holiday calendars', () => {
  assert.match(indexHtml, /id="calendar-accounts"/);
  assert.match(indexHtml, /id="calendar-add-account"/);
  assert.match(indexHtml, /id="calendar-holiday-list"/);
  assert.match(calendarJs, /list_calendar_accounts/);
  assert.match(calendarJs, /holidaysInRange/);
});
