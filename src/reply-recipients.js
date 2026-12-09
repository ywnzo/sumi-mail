const addresses = list => (list || '').split(',').map(address => address.trim())
  .filter(address => /^[^@\s,<>]+@[^@\s,<>]+$/u.test(address));

export function replyAllRecipients(message, accountAddress = '') {
  const seen = new Set([accountAddress.trim().toLowerCase()]);
  const unique = candidates => candidates.filter(address => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const replyTo = addresses(message.replyTo);
  const to = unique([...(replyTo.length ? replyTo : addresses(message.address)), ...addresses(message.to)]);
  const cc = unique(addresses(message.cc));
  if (to.length + cc.length < 2) return null;
  if (!to.length) to.push(cc.shift());
  return { to: to.join(', '), cc: cc.join(', ') };
}
