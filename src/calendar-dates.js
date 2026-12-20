const pad = value => String(value).padStart(2, '0');

export function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dayDate(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

export function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function monthGrid(date) {
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  const beginning = addDays(first, -((first.getDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, day) => addDays(beginning, day));
}

export function icalUTC(date) {
  return date.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
}

export function localInput(date) {
  return `${dayKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function inZone(parts, zone) {
  const [year, month, day, hour, minute, second] = parts;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  try {
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    });
    let target = utc;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = Object.fromEntries(format.formatToParts(target)
        .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
      const observed = Date.UTC(current.year, current.month - 1, current.day, current.hour, current.minute, current.second);
      if (observed === utc) return new Date(target);
      target += utc - observed;
    }
  } catch {
    // Some servers use private timezone identifiers. Keep their wall time visible.
  }
  return new Date(year, month - 1, day, hour, minute, second);
}

export function eventDate(value, zone = '') {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value || '');
  if (!match) return new Date(NaN);
  const parts = match.slice(1, 7).map(part => Number(part || 0));
  const [year, month, day, hour, minute, second] = parts;
  if (match[7]) return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (zone && match[4]) return inZone(parts, zone);
  return new Date(year, month - 1, day, hour, minute, second);
}

export function eventSpan(event) {
  const start = eventDate(event.start, event.startZone);
  const explicitEnd = eventDate(event.end, event.endZone);
  const end = Number.isFinite(+explicitEnd) && explicitEnd > start ? explicitEnd
    : event.allDay ? addDays(start, 1) : new Date(+start + 60_000);
  return { start, end };
}

export function shiftEventToDay(event, targetDayKey) {
  if (!event?.span?.start || !targetDayKey) return null;
  const originDay = dayDate(dayKey(event.span.start));
  const targetDay = dayDate(targetDayKey);
  const delta = Math.round((targetDay - originDay) / 86_400_000);
  if (!delta) return null;
  return {
    ...event,
    span: {
      start: addDays(event.span.start, delta),
      end: addDays(event.span.end, delta),
    },
  };
}
