import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { parsePlugin, validCalendarRange } from '../src/plugin-format.js';

const plugin = manifest => JSON.stringify({
  manifest: { id: 'agenda', name: 'Agenda', api: 1, ...manifest },
  html: '<main>Agenda</main>',
});

test('plugin packages accept explicit permissions and canonical HTTPS origins', () => {
  const { manifest } = parsePlugin(plugin({
    permissions: ['calendar.read'],
    network: ['https://calendar.example.com:8443'],
    commands: [{ id: 'new-task', title: 'Add a task', ignored: true }],
  }));
  assert.deepEqual(manifest.commands, [{ id: 'new-task', title: 'Add a task' }]);
  assert.deepEqual(manifest.permissions, ['calendar.read']);
  assert.deepEqual(manifest.network, ['https://calendar.example.com:8443']);
});

test('plugin packages reject invalid metadata and policy tokens', () => {
  assert.throws(() => parsePlugin('broken json'), /valid plugin JSON/);
  assert.throws(() => parsePlugin('null'), /valid Sumi v1 plugin/);
  for (const id of ['calendar', 'x/y', 12]) assert.throws(() => parsePlugin(plugin({ id })));
  assert.throws(() => parsePlugin(plugin({ permissions: ['mail.read'] })));
  for (const network of ['http://example.com', 'https://example.com/path', 'https://127.0.0.1',
    'https://plugin.localhost', "https://example.com; script-src *"]) {
    assert.throws(() => parsePlugin(plugin({ network: [network] })));
  }
  assert.throws(() => parsePlugin(plugin({ commands: [{ id: 'same', title: 'A' }, { id: 'same', title: 'B' }] })));
});

test('calendar grants require a valid UTC interval of at most 45 days', () => {
  assert.equal(validCalendarRange('20260201T100000Z', '20260318T100000Z'), true);
  assert.equal(validCalendarRange('20260201T100000Z', '20260318T100001Z'), false);
  assert.equal(validCalendarRange('20260229T100000Z', '20260318T100000Z'), false);
  assert.equal(validCalendarRange('20260201T100000Z', '20260201T100000Z'), false);
});
