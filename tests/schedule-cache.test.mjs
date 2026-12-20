import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readAgendaCache,
  readCalendarMeta,
  readCalendarMonth,
  writeAgendaCache,
  writeCalendarMeta,
  writeCalendarMonth,
} from '../src/schedule-cache.js';

function memoryStorage() {
  const store = new Map();
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  };
}

test('calendar meta cache stores and retrieves connections and calendars per account', () => {
  const storage = memoryStorage();
  assert.equal(readCalendarMeta('acct-1', storage), null);
  const meta = {
    connections: [{ id: 'acct-1', username: 'user@example.com' }],
    calendars: [{ connectionId: 'acct-1', url: 'https://dav/cal', name: 'Work', writable: true }],
  };
  writeCalendarMeta('acct-1', meta, storage);
  assert.deepEqual(readCalendarMeta('acct-1', storage), meta);
  assert.equal(readCalendarMeta('acct-2', storage), null);
});

test('calendar month cache stores events per range and evicts oldest entries beyond limit', () => {
  const storage = memoryStorage();
  for (let i = 0; i < 10; i++) {
    writeCalendarMonth('acct-1', `month-${i}`, [{ title: `Event ${i}` }], storage);
  }
  assert.equal(readCalendarMonth('acct-1', 'month-0', storage), null);
  assert.equal(readCalendarMonth('acct-1', 'month-1', storage), null);
  assert.deepEqual(readCalendarMonth('acct-1', 'month-9', storage), [{ title: 'Event 9' }]);
});

test('agenda cache returns cached week only when startDate matches today', () => {
  const storage = memoryStorage();
  const payload = {
    startDate: '2026-12-20',
    endDate: '2026-12-26',
    days: [{ date: '2026-12-20', entries: [{ kind: 'event', item: { title: 'Standup' }, time: '09:00' }] }],
    connected: true,
    lists: [],
    skipped: 0,
  };
  writeAgendaCache('acct-1', payload, storage);
  assert.deepEqual(readAgendaCache('acct-1', '2026-12-20', storage), payload);
  assert.equal(readAgendaCache('acct-1', '2026-12-21', storage), null);
});
