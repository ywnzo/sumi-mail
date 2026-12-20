import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { dayKey, eventDate, eventSpan, monthGrid, shiftEventToDay } from '../src/calendar-dates.js';

test('month grid includes six full weeks starting on Monday', () => {
  const days = monthGrid(new Date(2026, 11, 12));
  assert.equal(days.length, 42);
  assert.equal(dayKey(days[0]), '2026-11-30');
  assert.equal(dayKey(days[41]), '2027-01-10');
});

test('timed events follow named timezones and all-day dates do not shift', () => {
  assert.equal(eventDate('20261209T130000', 'Europe/Prague').toISOString(), '2026-12-09T12:00:00.000Z');
  assert.equal(eventDate('20260709T130000', 'Europe/Prague').toISOString(), '2026-07-09T11:00:00.000Z');
  const span = eventSpan({ start: '20261209', allDay: true });
  assert.equal(dayKey(span.start), '2026-12-09');
  assert.equal(dayKey(span.end), '2026-12-10');
});

test('shiftEventToDay moves an event to a new day while preserving time and duration', () => {
  const timed = {
    title: 'Design sync',
    allDay: false,
    span: { start: new Date(2026, 11, 10, 9, 30), end: new Date(2026, 11, 10, 11, 0) },
  };
  assert.equal(shiftEventToDay(timed, '2026-12-10'), null);
  const moved = shiftEventToDay(timed, '2026-12-15');
  assert.equal(dayKey(moved.span.start), '2026-12-15');
  assert.equal(moved.span.start.getHours(), 9);
  assert.equal(moved.span.start.getMinutes(), 30);
  assert.equal(dayKey(moved.span.end), '2026-12-15');
  assert.equal(moved.span.end.getHours(), 11);
  assert.equal(moved.span.end.getMinutes(), 0);
});
