import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
test('the assistant settings use a model dropdown and separate the API credential row', () => {
  assert.match(html, /<select id="ai-model" name="model"/);
  assert.match(html, /id="ai-key-row"/);
  assert.match(html, /id="ai-codex-status"[^>]*role="status"/);
});
