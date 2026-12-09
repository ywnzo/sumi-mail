import { icon } from './icons.js';
import { matchCommands } from './launcher-search.js';
import { $, escape } from './render.js';

export function createLauncher({ commands, execute }) {
  const dialog = $('launcher');
  const input = $('launcher-input');
  const list = $('launcher-list');
  const count = $('launcher-count');
  let matches = [];
  let active = -1;

  function select(index, scroll = false) {
    active = index;
    for (const [position, item] of Array.from(list.children).entries()) {
      if (item.getAttribute('role') === 'option') item.setAttribute('aria-selected', String(position === index));
    }
    const option = list.children[index];
    if (option) {
      input.setAttribute('aria-activedescendant', option.id);
      if (scroll) option.scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function update() {
    const query = input.value;
    matches = matchCommands(commands(Boolean(query.trim())), query).slice(0, 40);
    list.innerHTML = matches.map(({ title, glyph, section }, index) =>
      `<div class="launcher-option" id="command-${index}" role="option" aria-selected="false">
        <span class="launcher-icon">${icon(glyph)}</span><strong>${escape(title)}</strong>
        <span class="launcher-section">${escape(section)}</span></div>`).join('')
      || '<p class="launcher-empty" role="presentation">No matching commands.</p>';
    count.textContent = matches.length ? `${matches.length} results` : 'No matching commands';
    list.scrollTop = 0;
    select(matches.length ? 0 : -1);
  }

  function open() {
    if (dialog.open) {
      dialog.close();
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    input.value = '';
    update();
    dialog.showModal();
    input.focus();
  }

  function run(index) {
    const command = matches[index];
    if (!command) return;
    dialog.close();
    void execute(command);
  }

  input.addEventListener('input', update);
  input.addEventListener('keydown', event => {
    if (event.isComposing || !matches.length) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      run(active);
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      select((active + direction + matches.length) % matches.length, true);
    }
  });
  list.addEventListener('pointerdown', event => {
    if (event.target.closest('[role="option"]') && event.pointerType === 'mouse') event.preventDefault();
  });
  list.addEventListener('click', event => {
    const option = event.target.closest('[role="option"]');
    if (option) run(Array.from(list.children).indexOf(option));
  });
  return { open };
}
