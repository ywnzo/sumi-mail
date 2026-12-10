import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { cleanMailLabel, hasConditionalEmailMarkup, mailBlocks, mailInline } from '../src/mail-text.js';

test('mail labels preserve words from mixed languages and remove emoji sequences and controls', () => {
  assert.equal(cleanMailLabel('🔥 👨‍👩‍👦 𝑯𝒆𝒍𝒍𝒐 \u202e Česko・東京 ✦ 🇨🇿 1️⃣'), 'Hello Česko・東京');
  assert.equal(cleanMailLabel('⚙️  \u200b'), '');
});

test('plain mail structures headings, quotes, and lists without reading angle brackets as HTML', () => {
  const blocks = mailBlocks('# Heading\n\nHello <img src=x>\n\n- One\n- Two\n\n> Reply');
  assert.deepEqual(blocks.map(block => block.kind), ['heading', 'paragraph', 'list', 'quote']);
  assert.equal(blocks[1].text, 'Hello <img src=x>');
  assert.deepEqual(blocks[2].items, ['One', 'Two']);
});

test('plain mail links only to web addresses and keeps surrounding punctuation', () => {
  const tokens = mailInline('**Bold** [details](https://example.com/a_(b)), www.example.org. javascript:alert(1)');
  assert.equal(tokens[0].kind, 'strong');
  assert.deepEqual(tokens.filter(token => token.kind === 'link').map(token => token.href),
    ['https://example.com/a_(b)', 'https://www.example.org/']);
  assert.ok(tokens.some(token => token.text.includes('. javascript:alert')));
  assert.equal(mailInline('[launch](javascript:alert(1))').length, 1);
});


test('plain mail omits visible Outlook conditional-comment tokens', () => {
  const source = "Visible sentence.\n<!--[if !mso]><!-->\n<!--[if false]><!-->\nThe actual message.\n<!--<![endif]-->";
  assert.equal(hasConditionalEmailMarkup(source), true);
  assert.equal(mailBlocks(source).map(block => block.text).join(' '), 'Visible sentence. The actual message.');
  assert.equal(hasConditionalEmailMarkup('A normal HTML example: <div>Sample</div>'), false);
});
