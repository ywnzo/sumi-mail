export function createSettingsNavigation(dialog) {
  const tablist = dialog.querySelector('[role="tablist"]');
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const panels = tabs.map(tab => dialog.querySelector('#' + tab.getAttribute('aria-controls')));
  const content = dialog.querySelector('#settings-content');
  const narrow = matchMedia('(max-width: 620px)');
  let active = 0;

  function setOrientation() {
    tablist.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
  }
  setOrientation();
  narrow.addEventListener('change', setOrientation);

  function select(index) {
    active = index;
    tabs.forEach((tab, position) => {
      const selected = position === index;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[position].hidden = !selected;
    });
    content.scrollTop = 0;
    tabs[index].focus({ preventScroll: true });
    if (narrow.matches) tabs[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  tablist.addEventListener('click', event => {
    const index = tabs.indexOf(event.target.closest('[role="tab"]'));
    if (index >= 0) select(index);
  });

  tablist.addEventListener('keydown', event => {
    const previous = narrow.matches ? 'ArrowLeft' : 'ArrowUp';
    const next = narrow.matches ? 'ArrowRight' : 'ArrowDown';
    const last = tabs.length - 1;
    let index;
    switch (event.key) {
      case 'Home': index = 0; break;
      case 'End': index = last; break;
      case previous: index = active === 0 ? last : active - 1; break;
      case next: index = active === last ? 0 : active + 1; break;
      default: return;
    }
    event.preventDefault();
    select(index);
  });

  return {
    open(section) {
      if (!dialog.open) dialog.showModal();
      const index = tabs.findIndex(tab => tab.dataset.settingsTab === section);
      select(index < 0 ? active : index);
    },
  };
}
