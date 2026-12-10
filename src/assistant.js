import { call } from './api.js';
import { $ } from './render.js';
import { cleanupIds, mailScope } from './assistant-policy.js';

const providers = { openai: 'OpenAI API', codex: 'Codex CLI', claude: 'Claude CLI' };
const scopes = { selected: 'the open message', recent: 'the recent inbox', all: 'all locally cached mail' };

function explain(error) {
  return typeof error === 'string' ? error : error?.message || 'The assistant couldn’t complete the request.';
}

const modelChoices = {
  openai: [
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini' },
  ],
  claude: [
    { id: 'haiku', label: 'Claude Haiku' },
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'opus', label: 'Claude Opus' },
  ],
};

export function initAssistantSettings() {
  const form = $('ai-settings');
  const { provider, model, secret } = form.elements;
  const status = $('ai-settings-status');
  const codexStatus = $('ai-codex-status');
  const codexRefresh = $('ai-codex-refresh');
  const saveButton = $('ai-settings-save');
  let saved;
  let revision = 0;
  let codexRequest = 0;
  let codexModels = [];
  let codexProbe;

  function populateModels(selected = '') {
    const kind = provider.value;
    const defaultLabel = { codex: 'Codex default', claude: 'Claude default', openai: 'Default · GPT-5.4 mini' };
    const choices = kind === 'codex' ? codexModels : modelChoices[kind] || [];
    const options = [new Option(defaultLabel[kind], ''), ...choices.map(choice => new Option(choice.label, choice.id))];
    if (selected && !choices.some(choice => choice.id === selected)) {
      options.push(new Option(`Saved · ${selected}`, selected));
    }
    model.replaceChildren(...options);
    model.value = selected;
  }

  function showProvider(selected = '') {
    const kind = provider.value;
    const codex = kind === 'codex';
    $('ai-key-row').hidden = codex;
    secret.disabled = codex;
    $('ai-codex-connection').hidden = !codex;
    $('ai-key-label').textContent = kind === 'claude' ? 'Anthropic API key' : 'OpenAI API key';
    $('ai-provider-help').textContent = codex ? '' : 'Sumi stores your API key in the system keychain.';
    secret.placeholder = saved?.provider === kind && saved.hasSecret ? 'Saved in keychain' : 'API key';
    populateModels(selected);
  }

  async function checkCodex(activate = false) {
    if (provider.value !== 'codex') return;
    const request = ++codexRequest;
    codexRefresh.disabled = true;
    codexStatus.textContent = 'Checking Codex sign-in and models…';
    try {
      codexProbe ??= call('get_codex_connection').finally(() => { codexProbe = undefined; });
      const connection = await codexProbe;
      if (request !== codexRequest || provider.value !== 'codex') return;
      codexModels = connection.models;
      populateModels(model.value);
      codexStatus.textContent = connection.signedIn
        ? `Signed in with ${connection.auth}.${codexModels.length ? '' : ' Model list unavailable. The Codex default is available.'}`
        : 'Run codex login in your terminal, then check the connection again.';
      if (connection.signedIn && activate && saved?.provider !== 'codex') await saveProvider();
      else if (connection.signedIn && !saved) status.textContent = 'Codex CLI active.';
    } catch (error) {
      if (request === codexRequest && provider.value === 'codex') codexStatus.textContent = explain(error);
    } finally {
      if (request === codexRequest) codexRefresh.disabled = false;
    }
  }

  codexRefresh.addEventListener('click', () => void checkCodex(true));
  provider.addEventListener('change', () => {
    revision++;
    codexRequest++;
    secret.value = '';
    status.textContent = '';
    codexRefresh.disabled = false;
    showProvider(saved?.provider === provider.value ? saved.model : '');
    if (provider.value === 'codex') void checkCodex(true);
  });
  async function saveProvider() {
    if (saveButton.disabled) return;
    revision++;
    const settings = { provider: provider.value, model: model.value };
    const value = settings.provider === 'codex' ? '' : secret.value.trim();
    provider.disabled = model.disabled = secret.disabled = saveButton.disabled = true;
    try {
      await call('save_assistant_settings', { settings, secret: value });
      saved = { ...settings, hasSecret: Boolean(value || (saved?.provider === settings.provider && saved.hasSecret)) };
      secret.value = '';
      showProvider(model.value);
      status.textContent = `${providers[settings.provider]} active.`;
    } catch (error) {
      status.textContent = explain(error);
    } finally {
      provider.disabled = model.disabled = saveButton.disabled = false;
      secret.disabled = provider.value === 'codex';
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void saveProvider();
  });
  return async () => {
    const request = ++revision;
    showProvider();
    try {
      const current = await call('get_assistant_settings');
      if (revision !== request) return;
      saved = current;
      provider.value = current?.provider || provider.options[0].value;
      secret.value = '';
      status.textContent = current ? `${providers[current.provider]} active.` : '';
      showProvider(current?.model || '');
      if (provider.value === 'codex') void checkCodex();
    } catch (error) {
      if (revision === request) status.textContent = explain(error);
    }
  };
}

export function createMailAssistant({ context, openDraft, confirm, reload }) {
  const panel = $('assistant-chat');
  const prompt = $('assistant-prompt');
  const scopeSelect = $('assistant-scope');
  const timeline = $('assistant-timeline');
  const status = $('assistant-status');
  const send = $('assistant-send');
  let busy = false;
  let conversation = [];
  let generation = 0;
  let proposal;

  function append(text, className = '') {
    const entry = document.createElement('p');
    entry.className = className;
    entry.textContent = text;
    timeline.append(entry);
    timeline.scrollTop = timeline.scrollHeight;
  }

  function showProposal(text, label, action) {
    status.textContent = '';
    const card = document.createElement('section');
    card.className = 'assistant-approval';
    const explanation = document.createElement('p');
    explanation.textContent = text;
    const approve = document.createElement('button');
    approve.type = 'button';
    approve.className = 'button';
    approve.textContent = label;
    const decline = document.createElement('button');
    decline.type = 'button';
    decline.className = 'button';
    decline.textContent = 'Cancel';
    card.append(explanation, approve, decline);
    timeline.append(card);
    proposal = card;
    timeline.scrollTop = timeline.scrollHeight;
    function dismiss() {
      card.remove();
      if (proposal === card) proposal = undefined;
    }
    decline.addEventListener('click', () => {
      dismiss();
      append('Request cancelled.');
    }, { once: true });
    approve.addEventListener('click', () => {
      if (busy) return;
      dismiss();
      void run(action);
    }, { once: true });
  }

  function reset() {
    generation++;
    conversation = [];
    timeline.replaceChildren();
    prompt.value = '';
    scopeSelect.value = 'auto';
    status.textContent = '';
    proposal = undefined;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    send.disabled = true;
    status.textContent = 'Working…';
    const ticket = generation;
    try {
      await action();
    } catch (error) {
      if (ticket === generation) status.textContent = explain(error);
    } finally {
      busy = false;
      send.disabled = false;
      if (status.textContent === 'Working…') status.textContent = '';
    }
  }

  function sameAccount(original, ticket) {
    return ticket === generation && original.account === context().account;
  }

  function offerRead(scope, why, request, ticket) {
    const matched = mailScope(request.messages, request.account, request.selected, scope);
    if (!matched.length) {
      append(scope === 'selected' ? 'Open a message first, then ask again.' : 'There are no cached messages in that scope.');
      return;
    }
    const label = `Share ${matched.length} ${matched.length === 1 ? 'excerpt' : 'excerpts'} once`;
    showProposal(`${why ? `${why}\n\n` : ''}Share excerpts from ${scopes[scope]} with the selected provider?`, label, async () => {
      if (!sameAccount(request, ticket)) return;
      const response = await call('read_mail_assistant', {
        account: request.account, ids: matched.map(message => message.id), scope, prompt: request.prompt,
      });
      if (sameAccount(request, ticket)) await deliver(response, request, ticket, true);
    });
  }

  async function deliver(response, request, ticket, fromMail = false) {
    if (response.kind === 'say') {
      append(response.text);
      if (!fromMail) conversation.push(`Assistant: ${response.text.slice(0, 1000)}`);
    } else if (response.kind === 'draft') {
      showProposal(`Review the draft before sending.\n\nTo: ${response.to || 'Choose a recipient'}\nSubject: ${response.subject || '(No subject)'}\n\n${response.body}`,
        'Open draft', async () => {
          if (!sameAccount(request, ticket)) return;
          await openDraft(response);
          panel.hidePopover();
        });
    } else if (response.kind === 'read' && !fromMail && ['selected', 'recent'].includes(response.scope)) {
      offerRead(response.scope, response.text, request, ticket);
    } else if (response.kind === 'clear' && !fromMail && ['archive', 'trash'].includes(response.operation)) {
      const ids = cleanupIds(request.messages, request.account);
      if (!ids.length) { append('The cached inbox is empty.'); return; }
      const folder = response.operation === 'archive' ? 'Archive' : 'Trash';
      showProposal(`Move the ${ids.length} messages currently cached in Inbox to ${folder}?`, 'Review move', async () => {
        if (!sameAccount(request, ticket)) return;
        const approved = await confirm(`Move ${ids.length} inbox messages?`,
          `These messages will move to ${folder} in the active mailbox. Other folders will stay as they are.`, `Move to ${folder}`);
        if (!approved || !sameAccount(request, ticket)) return;
        try {
          const count = await call('clear_assistant_inbox', { account: request.account, ids, operation: response.operation });
          if (sameAccount(request, ticket)) append(`Moved ${count} messages to ${folder}.`);
        } finally {
          if (sameAccount(request, ticket)) await reload();
        }
      });
    } else {
      throw new Error('The assistant returned an unsupported action.');
    }
  }

  $('assistant-form').addEventListener('submit', event => {
    event.preventDefault();
    const text = prompt.value.trim();
    if (busy || !text) return;
    proposal?.remove();
    proposal = undefined;
    const ticket = generation;
    const request = { ...context(), prompt: text };
    const scope = scopeSelect.value;
    prompt.value = '';
    scopeSelect.value = 'auto';
    append(text, 'assistant-user');
    if (scope !== 'auto') { offerRead(scope, '', request, ticket); return; }
    const history = conversation.slice(-6).join('\n').slice(-6500);
    conversation.push(`User: ${text.slice(0, 1000)}`);
    if (conversation.length > 12) conversation.splice(0, conversation.length - 12);
    void run(async () => {
      const response = await call('ask_mail_assistant', { request: {
        mode: 'plan', prompt: history ? `${history}\nUser's latest request: ${text}` : text,
      } });
      if (sameAccount(request, ticket)) await deliver(response, request, ticket);
    });
  });

  panel.addEventListener('toggle', event => {
    $('assistant-toggle').setAttribute('aria-expanded', String(event.newState === 'open'));
    if (event.newState === 'open') prompt.focus();
  });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      panel.hidePopover();
      $('assistant-toggle').focus();
    }
  });
  return { open: () => panel.showPopover(), reset };
}

export function initComposerAssistant({ current, insert }) {
  const panel = $('compose-ai');
  const trigger = $('compose-ai-trigger');
  const prompt = $('compose-ai-prompt');
  const generate = $('compose-ai-generate');
  const status = $('compose-ai-status');
  const proposal = $('compose-ai-proposal');
  let draft;
  let revision = 0;
  function position() {
    const rect = trigger.getBoundingClientRect();
    const below = innerHeight - rect.bottom - 13;
    const above = rect.top - 13;
    const flip = below < 220 && above > below;
    panel.style.right = `${Math.max(8, innerWidth - rect.right)}px`;
    panel.style.top = flip ? 'auto' : `${rect.bottom + 5}px`;
    panel.style.bottom = flip ? `${innerHeight - rect.top + 5}px` : 'auto';
    panel.style.maxHeight = `${Math.max(0, flip ? above : below)}px`;
  }
  panel.addEventListener('beforetoggle', event => {
    if (event.newState === 'open') position();
  });
  window.addEventListener('resize', () => {
    if (panel.matches(':popover-open')) position();
  });
  prompt.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!event.isComposing && event.keyCode !== 229) generate.click();
  });
  generate.addEventListener('click', async () => {
    const text = prompt.value.trim();
    if (!text || generate.disabled) return;
    const version = ++revision;
    const id = current();
    generate.disabled = true;
    proposal.hidden = true;
    status.textContent = 'Writing…';
    try {
      const response = await call('ask_mail_assistant', { request: { mode: 'compose', prompt: text } });
      if (version !== revision || id !== current()) return;
      if (response.kind !== 'draft') throw new Error('The provider did not return a draft.');
      draft = response;
      $('compose-ai-preview').textContent = response.body;
      proposal.hidden = false;
      status.textContent = '';
    } catch (error) {
      if (version === revision && id === current()) status.textContent = explain(error);
    } finally {
      if (version === revision) generate.disabled = false;
    }
  });
  $('compose-ai-insert').addEventListener('click', () => {
    if (!draft) return;
    if (panel.matches(':popover-open')) panel.hidePopover();
    insert(draft);
    proposal.hidden = true;
    draft = undefined;
  });
  return () => {
    revision++;
    generate.disabled = false;
    prompt.value = '';
    status.textContent = '';
    proposal.hidden = true;
    draft = undefined;
    if (panel.matches(':popover-open')) panel.hidePopover();
  };
}
