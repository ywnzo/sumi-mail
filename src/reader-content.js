const readerFields = [
  'id', 'account', 'folder', 'sender', 'address', 'to', 'cc', 'bcc', 'subject',
  'body', 'date', 'label', 'htmlVersion',
];

export function sameReaderContent(previous, next) {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return readerFields.every(field => previous[field] === next[field])
    && previous.attachments.length === next.attachments.length
    && previous.attachments.every((file, index) =>
      file.name === next.attachments[index].name && file.size === next.attachments[index].size);
}
