import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { dayKey, eventDate, eventSpan, monthGrid } from '../src/calendar-dates.js';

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
