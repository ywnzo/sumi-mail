import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchCommands } from '../src/launcher-search.js';

const commands = [
  { title: 'Search mail', keywords: 'find filter' },
  { title: 'Open Inbox', keywords: 'mailbox go folder' },
  { title: 'Use compact density', keywords: 'spacing rows' },
  { title: 'Project Inbox redesign', keywords: 'message' },
  { title: 'Hide sidebar', keywords: 'zen folders' },
];

test('launcher ranks exact titles and title prefixes ahead of general matches', () => {
  assert.deepEqual(matchCommands(commands, 'open inbox'), [commands[1]]);
  assert.deepEqual(matchCommands(commands, 'inbox'), [commands[1], commands[3]]);
});

test('launcher supports keyword aliases and multi-word searches in either order', () => {
  assert.deepEqual(matchCommands(commands, 'spacing compact'), [commands[2]]);
  assert.deepEqual(matchCommands(commands, 'zen'), [commands[4]]);
  assert.deepEqual(matchCommands(commands, '   '), commands);
  assert.deepEqual(matchCommands(commands, 'other thing'), []);
});
