export const canSelectMessage = message => message.folder !== 'drafts';

export function selectionRange(messages, anchor, target) {
  const end = messages.findIndex(message => message.id === target);
  if (end < 0) return [];
  const start = messages.findIndex(message => message.id === anchor);
  const from = start < 0 ? end : start;
  return messages.slice(Math.min(from, end), Math.max(from, end) + 1).filter(canSelectMessage);
}

export function moveSelection(messages, checked, destination) {
  return messages.filter(message => canSelectMessage(message) && checked.has(message.id) && message.folder !== destination)
    .map(({ id, folder }) => ({ id, folder }));
}
