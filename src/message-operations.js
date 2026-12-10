export const swipeChoices = [
  ['none', 'No action'],
  ['archive', 'Archive'],
  ['trash', 'Move to Trash'],
  ['inbox', 'Move to Inbox'],
  ['read', 'Toggle read status'],
  ['star', 'Toggle star'],
];

export function swipeActionFor(message, choice) {
  if (!message || message.folder === 'drafts') return;
  if (choice === 'read') {
    return message.unread ? { action: 'read', label: 'Mark as read' } : { action: 'unread', label: 'Mark as unread' };
  }
  if (choice === 'star') return { action: 'star', label: message.starred ? 'Remove star' : 'Star' };
  const label = swipeChoices.find(([action]) => action === choice)?.[1];
  if (label && choice !== 'none' && message.folder !== choice) return { action: choice, label };
}

export function reconcileMessageMove(messages, attempted, moved, restoreMissing = false) {
  const sources = new Map(attempted.map(message => [message.id, message.folder]));
  const completed = new Set(moved);
  const remaining = messages.filter(message => !completed.has(message.id) || sources.get(message.id) !== message.folder);
  if (!restoreMissing) return remaining;
  const present = new Set(remaining.map(message => message.id));
  return remaining.concat(attempted.filter(message => !completed.has(message.id) && !present.has(message.id)));
}
