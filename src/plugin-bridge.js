(() => {
  let session;
  const pending = new Map();
  const commands = new Set();
  const themes = new Set();
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });

  function request(method, value, timeoutMs = 30_000) {
    return ready.then(() => new Promise((resolve, reject) => {
      const id = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Sumi did not answer this request.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      parent.postMessage({ sumi: 'request', session, id, method, value }, '*');
    }));
  }

  function applyTheme(theme, palette) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.palette = palette ?? '';
    document.documentElement.style.colorScheme = theme;
    for (const listener of themes) listener(theme);
  }

  window.addEventListener('message', event => {
    if (event.source !== parent || !event.data) return;
    const message = event.data;
    if (message.sumi === 'init' && !session) {
      session = message.session;
      applyTheme(message.theme, message.palette);
      resolveReady();
      return;
    }
    if (!session || message.session !== session) return;
    if (message.sumi === 'response') {
      const current = pending.get(message.id);
      if (!current) return;
      pending.delete(message.id);
      clearTimeout(current.timeout);
      if (message.error) current.reject(new Error(message.error));
      else current.resolve(message.value);
    } else if (message.sumi === 'command') {
      for (const listener of commands) listener(message.command);
    } else if (message.sumi === 'theme') applyTheme(message.theme, message.palette);
  });

  Object.defineProperty(window, 'sumi', {
    value: Object.freeze({
      ready,
      agendaWeek: () => request('agenda.week', null, 90_000),
      agendaWeekCached: () => request('agenda.weekCached', null, 5_000),
      changeAgendaTask: (calendar, change) => request('agenda.changeTask', { calendar, change }),
      getState: () => request('storage.get'),
      setState: value => request('storage.set', value),
      onCommand(listener) { commands.add(listener); return () => commands.delete(listener); },
      onTheme(listener) { themes.add(listener); return () => themes.delete(listener); },
      calendar: Object.freeze({
        list: () => request('calendar.list'),
        events: (calendar, start, end) => request('calendar.events', { calendar, start, end }),
      }),
    }),
  });
  window.addEventListener('keydown', event => {
    if (session && event.isTrusted && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
        && !event.repeat && event.code === 'Space') {
      event.preventDefault();
      parent.postMessage({ sumi: 'shortcut', session }, '*');
    }
  });
  document.addEventListener('DOMContentLoaded', () => parent.postMessage({ sumi: 'ready' }, '*'), { once: true });
})();
