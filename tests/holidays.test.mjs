import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holidayCalendars, holidaysInRange } from '../src/holidays.js';
import { groupAgendaWeek } from '../src/agenda-week.js';

test('holidayCalendars exposes Czech, Slovak, German, UK, US, and International holiday calendars', () => {
  const ids = holidayCalendars.map(c => c.id);
  for (const id of ['holiday:cz', 'holiday:sk', 'holiday:de', 'holiday:gb', 'holiday:us', 'holiday:intl']) {
    assert.ok(ids.includes(id), `missing ${id}`);
  }
});

test('Czech holidays include fixed dates and movable Easter holidays for 2026', () => {
  const events = holidaysInRange('holiday:cz', new Date(2026, 0, 1), new Date(2026, 11, 31));
  const titles = new Map(events.map(e => [e.start, e.title]));
  assert.equal(titles.get('20260101'), 'New Year’s Day');
  assert.equal(titles.get('20260403'), 'Good Friday');
  assert.equal(titles.get('20260406'), 'Easter Monday');
  assert.equal(titles.get('20261028'), 'Independent Czechoslovak State Day');
  assert.equal(titles.get('20261224'), 'Christmas Eve');
  assert.ok(events.every(e => e.allDay === true && e.holiday === true));
});

test('US holidays compute nth-weekday holidays accurately for 2026', () => {
  const events = holidaysInRange('holiday:us', new Date(2026, 0, 1), new Date(2026, 11, 31));
  const titles = new Map(events.map(e => [e.start, e.title]));
  assert.equal(titles.get('20260119'), 'Martin Luther King Jr. Day');
  assert.equal(titles.get('20260525'), 'Memorial Day');
  assert.equal(titles.get('20261126'), 'Thanksgiving Day');
});

test('holiday events integrate into groupAgendaWeek with all-day timing and calendar color', () => {
  const start = new Date(2026, 11, 20);
  const end = new Date(2026, 11, 27);
  const events = holidaysInRange('holiday:cz', start, end);
  const week = groupAgendaWeek({ events }, start);
  const eve = week.days.find(d => d.date === '2026-12-24');
  assert.ok(eve);
  assert.equal(eve.entries[0].item.title, 'Christmas Eve');
  assert.equal(eve.entries[0].item.list, 'Czech Holidays');
  assert.equal(eve.entries[0].time, 'All day');
  assert.ok(eve.entries[0].item.calendarColor);
});
