import { addDays, dayDate, dayKey, eventDate, eventSpan } from './calendar-dates.js';

const dayCount = 7;

export function agendaWindow(now = new Date()) {
  const start = dayDate(dayKey(now));
  return { start, end: addDays(start, dayCount) };
}

export function groupAgendaWeek({ events = [], tasks = [] }, start) {
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  const days = Array.from({ length: dayCount }, (_, index) => {
    const day = addDays(start, index);
    return { day, next: addDays(day, 1), date: dayKey(day), entries: [] };
  });
  const byDate = new Map(days.map(day => [day.date, day]));

  for (const task of tasks) {
    const due = eventDate(task.due, task.dueZone);
    const day = Number.isFinite(+due) ? byDate.get(dayKey(due)) : undefined;
    if (!day) continue;
    const timed = task.due.includes('T');
    day.entries.push({
      kind: 'task', item: task, time: timed ? 'Due ' + time.format(due) : 'Due',
      order: timed ? +due : +day.day,
    });
  }

  for (const event of events) {
    const span = eventSpan(event);
    if (!Number.isFinite(+span.start)) continue;
    for (const day of days) {
      if (span.start >= day.next || span.end <= day.day) continue;
      const ongoing = span.start < day.day;
      const endsToday = span.end < day.next && span.end > span.start;
      const startLabel = ongoing ? 'Continues' : time.format(span.start);
      const label = event.allDay ? 'All day' : ongoing && endsToday
        ? 'Until ' + time.format(span.end)
        : !ongoing && endsToday && event.end ? startLabel + '–' + time.format(span.end) : startLabel;
      day.entries.push({
        kind: 'event', item: { title: event.title, list: event.list, location: event.location,
          color: event.color, calendarColor: event.calendarColor },
        time: label, order: event.allDay || ongoing ? +day.day - 1 : +span.start,
      });
    }
  }

  return {
    startDate: days[0].date,
    endDate: days[dayCount - 1].date,
    days: days.filter(({ entries }) => entries.length).map(({ date, entries }) => ({
      date,
      entries: entries.sort((a, b) => a.order - b.order).map(({ order, ...entry }) => entry),
    })),
  };
}
