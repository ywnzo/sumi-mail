import { addDays, dayKey } from './calendar-dates.js';

export const holidayCalendars = [
  { id: 'holiday:cz', name: 'Czech Holidays' },
  { id: 'holiday:sk', name: 'Slovak Holidays' },
  { id: 'holiday:de', name: 'German Holidays' },
  { id: 'holiday:gb', name: 'UK Bank Holidays' },
  { id: 'holiday:us', name: 'US Federal Holidays' },
  { id: 'holiday:intl', name: 'International Holidays' },
];

function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function nthWeekday(year, monthIndex, weekday, nth) {
  const first = new Date(year, monthIndex, 1);
  const offset = (weekday - first.getDay() + 7) % 7;
  return new Date(year, monthIndex, 1 + offset + (nth - 1) * 7);
}

function lastWeekday(year, monthIndex, weekday) {
  const last = new Date(year, monthIndex + 1, 0);
  const offset = (last.getDay() - weekday + 7) % 7;
  return new Date(year, monthIndex, last.getDate() - offset);
}

function entriesForYear(id, year) {
  const easter = easterSunday(year);
  const fixed = (m, d, title) => [new Date(year, m - 1, d), title];
  const rel = (offset, title) => [addDays(easter, offset), title];
  switch (id) {
    case 'holiday:cz':
      return [
        fixed(1, 1, 'New Year’s Day'),
        rel(-2, 'Good Friday'),
        rel(1, 'Easter Monday'),
        fixed(5, 1, 'Labour Day'),
        fixed(5, 8, 'Liberation Day'),
        fixed(7, 5, 'Saints Cyril and Methodius Day'),
        fixed(7, 6, 'Jan Hus Day'),
        fixed(9, 28, 'Czech Statehood Day'),
        fixed(10, 28, 'Independent Czechoslovak State Day'),
        fixed(11, 17, 'Struggle for Freedom and Democracy Day'),
        fixed(12, 24, 'Christmas Eve'),
        fixed(12, 25, 'Christmas Day'),
        fixed(12, 26, 'St. Stephen’s Day'),
      ];
    case 'holiday:sk':
      return [
        fixed(1, 1, 'Day of the Establishment of the Slovak Republic'),
        fixed(1, 6, 'Epiphany'),
        rel(-2, 'Good Friday'),
        rel(1, 'Easter Monday'),
        fixed(5, 1, 'Labour Day'),
        fixed(5, 8, 'Day of Victory over Fascism'),
        fixed(7, 5, 'Saints Cyril and Methodius Day'),
        fixed(8, 29, 'Slovak National Uprising Anniversary'),
        fixed(9, 15, 'Day of Our Lady of the Seven Sorrows'),
        fixed(11, 1, 'All Saints’ Day'),
        fixed(11, 17, 'Struggle for Freedom and Democracy Day'),
        fixed(12, 24, 'Christmas Eve'),
        fixed(12, 25, 'Christmas Day'),
        fixed(12, 26, 'St. Stephen’s Day'),
      ];
    case 'holiday:de':
      return [
        fixed(1, 1, 'New Year’s Day'),
        rel(-2, 'Good Friday'),
        rel(1, 'Easter Monday'),
        fixed(5, 1, 'Labour Day'),
        rel(39, 'Ascension Day'),
        rel(50, 'Whit Monday'),
        fixed(10, 3, 'German Unity Day'),
        fixed(12, 25, 'Christmas Day'),
        fixed(12, 26, 'St. Stephen’s Day'),
      ];
    case 'holiday:gb':
      return [
        fixed(1, 1, 'New Year’s Day'),
        rel(-2, 'Good Friday'),
        rel(1, 'Easter Monday'),
        [nthWeekday(year, 4, 1, 1), 'Early May Bank Holiday'],
        [lastWeekday(year, 4, 1), 'Spring Bank Holiday'],
        [lastWeekday(year, 7, 1), 'Summer Bank Holiday'],
        fixed(12, 25, 'Christmas Day'),
        fixed(12, 26, 'Boxing Day'),
      ];
    case 'holiday:us':
      return [
        fixed(1, 1, 'New Year’s Day'),
        [nthWeekday(year, 0, 1, 3), 'Martin Luther King Jr. Day'],
        [nthWeekday(year, 1, 1, 3), 'Presidents’ Day'],
        [lastWeekday(year, 4, 1), 'Memorial Day'],
        fixed(6, 19, 'Juneteenth'),
        fixed(7, 4, 'Independence Day'),
        [nthWeekday(year, 8, 1, 1), 'Labor Day'],
        [nthWeekday(year, 9, 1, 2), 'Columbus / Indigenous Peoples’ Day'],
        fixed(11, 11, 'Veterans Day'),
        [nthWeekday(year, 10, 4, 4), 'Thanksgiving Day'],
        fixed(12, 25, 'Christmas Day'),
      ];
    case 'holiday:intl':
      return [
        fixed(1, 1, 'New Year’s Day'),
        fixed(2, 14, 'Valentine’s Day'),
        fixed(3, 8, 'International Women’s Day'),
        fixed(4, 22, 'Earth Day'),
        fixed(10, 31, 'Halloween'),
        fixed(12, 31, 'New Year’s Eve'),
      ];
    default:
      return [];
  }
}

export function holidaysInRange(id, startDate, endDate) {
  const calendar = holidayCalendars.find(item => item.id === id);
  if (!calendar) return [];
  const startYear = startDate.getFullYear();
  const endYear = endDate.getFullYear();
  const items = [];
  for (let year = startYear; year <= endYear; year++) {
    for (const [date, title] of entriesForYear(id, year)) {
      if (date < startDate || date > endDate) continue;
      const start = dayKey(date).replaceAll('-', '');
      const end = dayKey(addDays(date, 1)).replaceAll('-', '');
      items.push({
        resource: `${id}:${start}`,
        etag: '',
        title,
        list: calendar.name,
        description: calendar.name,
        location: '',
        calendarColor: '#8b9a6b',
        start,
        end,
        allDay: true,
        recurring: false,
        holiday: true,
        calendarUrl: id,
      });
    }
  }
  return items;
}
