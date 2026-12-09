import { call } from './api.js';
import { escape } from './render.js';

import { recipientToken, insertRecipient } from './recipient-token.js';

export function initRecipientSuggestions(form, getAccount) {
  const fields = ['to', 'cc', 'bcc'].map(name => form.elements[name]);
  for (const input of fields) {
    const list = document.getElementById(input.getAttribute('aria-controls'));
    let suggestions = [];
    let active = -1;
    let timer;
    let request = 0;

    function close() {
      clearTimeout(timer);
      request++;
      suggestions = [];
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    }

    function choose(index) {
      const match = suggestions[index];
      if (!match) return;
      const token = recipientToken(input.value, input.selectionStart);
      const replacement = insertRecipient(input.value, token, match.email);
      input.value = replacement.value;
      input.focus();
      input.setSelectionRange(replacement.caret, replacement.caret);
      close();
    }

    function update() {
      close();
      const value = input.value;
      const token = recipientToken(value, input.selectionStart);
      const account = getAccount();
      if (!token.query || !account) return;
      const excluded = fields.flatMap(field => {
        if (field !== input) return field.value.split(',');
        return (value.slice(0, token.start) + ',' + value.slice(token.end)).split(',');
      }).map(email => email.trim()).filter(Boolean);
      const version = request;
      timer = setTimeout(async () => {
        try {
          const matches = await call('suggest_recipients', { account, query: token.query, excluded });
          if (version !== request || document.activeElement !== input || input.disabled
              || input.value !== value || token.start !== recipientToken(value, input.selectionStart).start) return;
          suggestions = matches;
          if (!matches.length) return;
          list.innerHTML = matches.map(({ name, email, source }, index) =>
            `<div id="${list.id}-${index}" class="recipient-option" role="option" aria-selected="false" data-index="${index}">
              <div><strong>${escape(name || email)}</strong>${name ? `<small>${escape(email)}</small>` : ''}</div>
              <small>${escape(source)}</small>
            </div>`).join('');
          list.scrollTop = 0;
          list.hidden = false;
          input.setAttribute('aria-expanded', 'true');
        } catch {
          // A mailbox read failure should leave manual entry available.
          if (version === request) close();
        }
      }, 110);
    }

    input.addEventListener('input', event => { if (!event.isComposing) update(); });
    input.addEventListener('compositionend', update);
    input.addEventListener('click', update);
    input.addEventListener('blur', close);
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape' && !list.hidden) {
        event.preventDefault();
        close();
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        if (list.hidden) {
          if (event.key === 'ArrowDown' && input.value.trim()) {
            event.preventDefault();
            update();
          }
          return;
        }
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        active = active === -1 && step === -1 ? suggestions.length - 1
          : (active + step + suggestions.length) % suggestions.length;
        for (const [index, option] of Array.from(list.children).entries()) {
          option.setAttribute('aria-selected', String(index === active));
        }
        const option = list.children[active];
        input.setAttribute('aria-activedescendant', option.id);
        option.scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'Enter' && !list.hidden) {
        event.preventDefault();
        choose(active === -1 ? 0 : active);
      } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        close();
      }
    });
    list.addEventListener('pointerdown', event => {
      if (event.target.closest('[role="option"]')) event.preventDefault();
    });
    list.addEventListener('click', event => {
      const option = event.target.closest('[role="option"]');
      if (option) choose(Number(option.dataset.index));
    });
    form.closest('dialog').addEventListener('close', close);
  }
}
