export function mailScope(messages, account, selected, scope) {
  const local = messages.filter(message => message.account === account);
  if (scope === 'selected') return local.filter(message => message.id === selected);
  const recent = (scope === 'recent' ? local.filter(message => message.folder === 'inbox') : local)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  return scope === 'all' ? recent : scope === 'recent' ? recent.slice(0, 12) : [];
}

export function cleanupIds(messages, account) {
  return messages.filter(message => message.account === account && message.folder === 'inbox')
    .map(message => message.id);
}
