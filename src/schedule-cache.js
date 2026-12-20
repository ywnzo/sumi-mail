const MAX_CACHED_MONTHS = 8;

function defaultStorage() {
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

function readJson(key, storage = defaultStorage()) {
  if (!storage || !key) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key, value, storage = defaultStorage()) {
  if (!storage || !key) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota or storage errors; live data still renders normally.
  }
}

export function readCalendarMeta(accountId, storage = defaultStorage()) {
  if (!accountId) return null;
  const parsed = readJson(`sumi.calendar.cache.meta.${accountId}`, storage);
  if (!parsed || !Array.isArray(parsed.connections) || !Array.isArray(parsed.calendars)) return null;
  return parsed;
}

export function writeCalendarMeta(accountId, meta, storage = defaultStorage()) {
  if (!accountId) return;
  writeJson(`sumi.calendar.cache.meta.${accountId}`, {
    connections: Array.isArray(meta?.connections) ? meta.connections : [],
    calendars: Array.isArray(meta?.calendars) ? meta.calendars : [],
  }, storage);
}

export function readCalendarMonth(accountId, rangeKey, storage = defaultStorage()) {
  if (!accountId || !rangeKey) return null;
  const map = readJson(`sumi.calendar.cache.months.${accountId}`, storage);
  if (!map || typeof map !== 'object' || !Array.isArray(map[rangeKey])) return null;
  return map[rangeKey];
}

export function writeCalendarMonth(accountId, rangeKey, events, storage = defaultStorage()) {
  if (!accountId || !rangeKey || !Array.isArray(events)) return;
  const key = `sumi.calendar.cache.months.${accountId}`;
  const existing = readJson(key, storage);
  const next = existing && typeof existing === 'object' ? { ...existing } : {};
  delete next[rangeKey];
  next[rangeKey] = events;
  const keys = Object.keys(next);
  while (keys.length > MAX_CACHED_MONTHS) {
    delete next[keys.shift()];
  }
  writeJson(key, next, storage);
}

export function readAgendaCache(accountId, startDate, storage = defaultStorage()) {
  if (!accountId || !startDate) return null;
  const cached = readJson(`sumi.agenda.cache.${accountId}`, storage);
  if (!cached || cached.startDate !== startDate || !Array.isArray(cached.days)) return null;
  return cached;
}

export function writeAgendaCache(accountId, payload, storage = defaultStorage()) {
  if (!accountId || !payload?.startDate) return;
  writeJson(`sumi.agenda.cache.${accountId}`, payload, storage);
}
