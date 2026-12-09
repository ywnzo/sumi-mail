export function recipientToken(value, caret) {
  const start = caret ? value.lastIndexOf(',', caret - 1) + 1 : 0;
  const separator = value.indexOf(',', caret);
  const end = separator === -1 ? value.length : separator;
  return { start, end, query: value.slice(start, end).trim() };
}

export function insertRecipient(value, token, email) {
  const leading = value.slice(token.start, token.end).match(/^\s*/)[0];
  const prefix = value.slice(0, token.start) + leading + email;
  const suffix = value.slice(token.end);
  const tail = suffix || ', ';
  return { value: prefix + tail, caret: prefix.length + (suffix ? 0 : tail.length) };
}
