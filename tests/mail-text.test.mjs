import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { cleanMailLabel, needsPlainProjection, mailBlocks, mailInline } from '../src/mail-text.js';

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

test('plain mail shortens exposed long URLs without changing their destinations', () => {
  const href = 'https://example.com/orders/details?tracking=' + 'abc'.repeat(100) + '#receipt';
  const tokens = mailInline(`Order [${href}]. [${href}](${href}) [View order](${href})`);
  assert.deepEqual(tokens.filter(token => token.kind === 'link'), [
    { kind: 'link', text: 'example.com/orders/details…', href },
    { kind: 'link', text: 'example.com/orders/details…', href },
    { kind: 'link', text: 'View order', href },
  ]);
  assert.equal(tokens[2].text, ']. ');

  const longPath = 'https://br-cdn.example.com/orders/' + 'abc'.repeat(100) + '/click';
  const [link] = mailInline(longPath);
  assert.equal(link.href, longPath);
  assert.match(link.text, /^br-cdn\.example\.com\/orders\/.*…$/u);
  assert.ok(link.text.length <= 56);
  assert.equal(mailInline('https://example.com/help')[0].text, 'https://example.com/help');
  assert.equal(mailInline('`' + href + '`')[0].text, href);
});

test('plain mail omits visible Outlook conditional-comment tokens', () => {
  const source = "Visible sentence.\n<!--[if !mso]><!-->\n<!--[if false]><!-->\nThe actual message.\n<!--<![endif]-->";
  assert.equal(needsPlainProjection(source), true);
  assert.equal(mailBlocks(source).map(block => block.text).join(' '), 'Visible sentence. The actual message.');
  assert.equal(needsPlainProjection('A normal HTML example: <div>Sample</div>'), false);
});

test('reader can recover a flattened receipt without overriding well-structured plain text', () => {
  const link = '[https://orders.example.com/r/' + 'a'.repeat(90) + ']';
  const items = ['Bread', 'Milk', 'Green tea'].map(name => `${name} ${link} 1 × 30 Kč ${link}`);
  assert.equal(needsPlainProjection(items.join(' ')), true);
  assert.equal(needsPlainProjection(items.join('\n')), false);
  assert.equal(needsPlainProjection(`Please see ${link} to download your receipt.`), false);
  assert.equal(needsPlainProjection('[View receipt](https://orders.example.com/receipt) '.repeat(5)), false);
  assert.equal(needsPlainProjection('  '), true);
});

test('newsletter style leaks and scattered tracking references use the readable projection', () => {
  const styled = 'Aukro news. @import url("https://fonts.example.com/css"); table { border-collapse: collapse; } @media only screen and (max-width: 550px) { td { width: 100%; } }\nElectronics on sale';
  assert.equal(needsPlainProjection(styled), true);
  assert.equal(mailBlocks(styled).map(block => block.text).join(' '),
    'Aukro news. \nElectronics on sale');
  assert.equal(needsPlainProjection('In CSS, write table { border-collapse: collapse; } like this.'), false);
  const tracker = '[https://click.example.com/f/a/' + 'a'.repeat(70) + ']';
  assert.equal(needsPlainProjection(Array.from({ length: 5 }, (_, i) => 'Offer ' + i + '\n' + tracker).join('\n\n')), true);
  assert.equal(needsPlainProjection('Two references\n' + tracker + '\n' + tracker), false);
  const newsletter = ['[Monthly offers]\n' + tracker, '[.]', tracker, tracker, tracker].join('\n\n');
  const text = mailBlocks(newsletter).map(block => block.text).join('\n');
  assert.match(text, /^\[Monthly offers\]\(https:\/\//);
  assert.doesNotMatch(text, /\[\.\]/);
});
