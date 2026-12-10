import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { agendaWindow, groupAgendaWeek } from '../src/agenda-week.js';
import { dayKey } from '../src/calendar-dates.js';

test('the rolling window spans seven local days across a month and year boundary', () => {
  const { start, end } = agendaWindow(new Date(2026, 11, 29, 22));
  assert.equal(dayKey(start), '2026-12-29');
  assert.equal(dayKey(end), '2027-01-05');
  assert.equal(start.getHours(), 0);
  assert.equal(end.getHours(), 0);
});

test('each day combines events in progress and due tasks without including the exclusive end', () => {
  const start = agendaWindow(new Date(2026, 11, 29)).start;
  const event = (title, start, end, allDay = false) => ({ title, start, end, allDay, list: 'Calendar' });
  const task = (title, due, dueZone) => ({ title, due, dueZone, list: 'Tasks' });
  const events = [
    event('Spans the first days', '20261228', '20261231', true),
    event('Late meeting', '20261229T130000', '20261229T140000'),
    event('Midnight cutoff', '20270104T230000', '20270105T000000'),
    event('Next week', '20270105', '20270106', true),
  ];
  const tasks = [
    task('Morning deadline', '20261229T090000'),
    task('Anytime deadline', '20261229'),
    task('Later task', '20270105'),
    task('Undated'),
  ];
  const result = groupAgendaWeek({ events, tasks }, start);
  assert.equal(result.days.length, 7);
  assert.deepEqual(result.days.map(day => day.date), ['2026-12-29', '2026-12-30', '2026-12-31',
    '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04']);
  assert.deepEqual(result.days[0].entries.map(({ item }) => item.title),
    ['Spans the first days', 'Anytime deadline', 'Morning deadline', 'Late meeting']);
  assert.deepEqual(result.days[1].entries.map(({ item }) => item.title), ['Spans the first days']);
  assert.equal(result.days[2].entries.length, 0);
  assert.deepEqual(result.days[6].entries.map(({ item }) => item.title), ['Midnight cutoff']);
  assert.ok(result.days.every(({ entries }) => entries.every(({ item }) => !['Later task', 'Undated'].includes(item.title))));
});
