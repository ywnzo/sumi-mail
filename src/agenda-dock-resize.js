const widthKey = 'sumi.workspace.agenda-width';
const minAgendaWidth = 305;
const maxAgendaWidth = 680;
const minReaderWidth = 380;
const keyboardStep = 16;

export function createAgendaDockResize(workspace, panel, handle) {
  const reader = workspace.querySelector('.reader');
  const stored = Number(localStorage.getItem(widthKey));
  let preferred = stored >= minAgendaWidth && stored <= maxAgendaWidth ? stored : null;
  let docked = false;
  let drag;
  let frame;

  function widthLimit() {
    const room = reader.getBoundingClientRect().width + panel.getBoundingClientRect().width;
    return Math.max(minAgendaWidth, Math.min(maxAgendaWidth, Math.floor(room - minReaderWidth)));
  }

  function bound(width, limit) {
    return Math.min(limit, Math.max(minAgendaWidth, Math.round(width)));
  }

  function update() {
    frame = undefined;
    if (!docked) return;
    const limit = widthLimit();
    const requested = drag?.width ?? preferred;
    if (requested === null) workspace.style.removeProperty('--agenda-dock-width');
    else workspace.style.setProperty('--agenda-dock-width', bound(requested, limit) + 'px');
    const actual = requested === null ? Math.round(panel.getBoundingClientRect().width) : bound(requested, limit);
    handle.setAttribute('aria-valuemax', String(limit));
    handle.setAttribute('aria-valuenow', String(actual));
    handle.setAttribute('aria-valuetext', actual + ' pixels');
  }

  function schedule() {
    if (docked && frame === undefined) frame = requestAnimationFrame(update);
  }

  function save(width) {
    preferred = width;
    if (width === null) localStorage.removeItem(widthKey);
    else localStorage.setItem(widthKey, String(width));
    if (frame !== undefined) cancelAnimationFrame(frame);
    update();
  }

  function finish(commit) {
    if (!drag) return;
    const { pointerId, width, original } = drag;
    drag = undefined;
    delete workspace.dataset.agendaResizing;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    if (commit && width !== original) save(width);
    else schedule();
  }

  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag || !docked) return;
    const original = Math.round(panel.getBoundingClientRect().width);
    drag = { pointerId: event.pointerId, start: event.clientX, original, width: original,
      direction: getComputedStyle(workspace).direction === 'rtl' ? -1 : 1 };
    handle.setPointerCapture(event.pointerId);
    workspace.dataset.agendaResizing = '';
    handle.focus({ preventScroll: true });
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointerId) return;
    drag.width = bound(drag.original + (drag.start - event.clientX) * drag.direction, widthLimit());
    schedule();
  });
  handle.addEventListener('pointerup', event => {
    if (event.pointerId === drag?.pointerId) finish(true);
  });
  for (const event of ['pointercancel', 'lostpointercapture']) {
    handle.addEventListener(event, e => {
      if (e.pointerId === drag?.pointerId) finish(false);
    });
  }

  handle.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      finish(false);
      return;
    }
    const current = Math.round(panel.getBoundingClientRect().width);
    const limit = widthLimit();
    const direction = getComputedStyle(workspace).direction === 'rtl' ? -1 : 1;
    let requested;
    switch (event.key) {
      case 'ArrowLeft': requested = current + keyboardStep * direction; break;
      case 'ArrowRight': requested = current - keyboardStep * direction; break;
      case 'Home': requested = minAgendaWidth; break;
      case 'End': requested = limit; break;
      default: return;
    }
    event.preventDefault();
    const width = bound(requested, limit);
    if (width !== current) save(width);
  });
  handle.addEventListener('dblclick', () => save(null));

  const observer = new ResizeObserver(schedule);
  for (const target of [workspace, workspace.querySelector('.sidebar'), workspace.querySelector('.list-pane')]) {
    observer.observe(target);
  }

  return function setDocked(visible) {
    docked = visible;
    handle.hidden = !visible;
    if (visible) schedule();
    else finish(false);
  };
}
