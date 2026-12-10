export function initMessageSwipe(list, { actionFor, execute }) {
  let drag;
  let suppressClick = false;

  list.addEventListener('pointerdown', event => {
    suppressClick = false;
    if (drag || !event.isPrimary || event.button !== 0 || !event.target.closest('.message-surface')) return;
    const row = event.target.closest('.message-item');
    const id = row?.querySelector('.message-row').dataset.value;
    if (!id) return;
    const left = actionFor(id, 'left');
    const right = actionFor(id, 'right');
    if (!left && !right) return;
    const listeners = new AbortController();
    const threshold = Math.min(115, Math.max(70, row.clientWidth * .28));
    drag = { row, id, left, right, threshold, x: event.clientX, y: event.clientY, pointer: event.pointerId, listeners };
    const options = { signal: listeners.signal };
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', finish, options);
    window.addEventListener('pointercancel', finish, options);
    window.addEventListener('blur', reset, options);
  }, { passive: true });

  list.addEventListener('click', event => {
    if (!suppressClick || !event.detail) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  function move(event) {
    if (!drag || drag.pointer !== event.pointerId) return;
    const { row, x, y, threshold } = drag;
    if (!row.isConnected) return reset();
    const dx = event.clientX - x;
    const dy = event.clientY - y;
    if (!drag.active) {
      if (Math.abs(dy) > 9 && Math.abs(dy) >= Math.abs(dx)) return reset();
      if (Math.abs(dx) < 11 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
      drag.active = true;
      row.setPointerCapture(event.pointerId);
    }
    const direction = dx < 0 ? 'left' : 'right';
    const action = drag[direction];
    row.dataset.swipe = direction;
    row.dataset.swipeKind = action?.action ?? '';
    row.dataset.swipeLabel = action?.label ?? '';
    row.toggleAttribute('data-swipe-ready', Boolean(action && Math.abs(dx) >= threshold));
    const offset = action ? Math.sign(dx) * Math.min(Math.abs(dx), threshold + 36) : 0;
    row.style.setProperty('--swipe-x', offset + 'px');
  }

  function finish(event) {
    if (!drag || drag.pointer !== event.pointerId) return;
    const { active, id, x, threshold } = drag;
    const dx = event.clientX - x;
    const action = drag[dx < 0 ? 'left' : 'right'];
    if (active) suppressClick = true;
    reset();
    if (active && event.type === 'pointerup' && action && Math.abs(dx) >= threshold) execute(id, action.action);
  }

  function reset() {
    if (!drag) return;
    const { row, listeners } = drag;
    listeners.abort();
    row.removeAttribute('data-swipe');
    row.removeAttribute('data-swipe-kind');
    row.removeAttribute('data-swipe-label');
    row.removeAttribute('data-swipe-ready');
    row.style.removeProperty('--swipe-x');
    drag = undefined;
  }
}
