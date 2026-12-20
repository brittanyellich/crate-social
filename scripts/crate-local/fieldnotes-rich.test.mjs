// The richBlocks option: FieldNotes' table, footnoteDefinition and typed
// callout kinds. These are our own cases, written to mirror the rules and the
// kinds of case pinned by montoulieu/fieldnotes d44d6d5
// (conformance/vectors/{table,footnote,callout}.json, docs/data-model.md);
// nothing is copied from there.
import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from './node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from './fieldnotes-core.mjs';
import { sha256 } from '../crate-hosted/vault-migrate-count.mjs';

const owner = 'did:plc:' + 'a'.repeat(24);
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const keys = ['3n4tmyebor7v2', '3n4tmyebor7v3', '3n4tmyebor7v4', '3n4tmyebor7v5'];
const doc = (markdown, i = 0, path = 'p' + i + '.md') => ({
  uri: space + '/' + owner + '/social.crate.experimental.document/' + keys[i],
  cid: 'bafy' + 'a'.repeat(55), authorDid: owner, path, markdown, createdAt: '2026-12-01T00:00:00Z',
});
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const blocks = (markdown, richBlocks) => converter.plan({ space, documents: [doc(markdown)], ...(richBlocks === undefined ? {} : { richBlocks }) })
  .records.filter(r => r.collection === 'ink.fieldnotes.block');
const kinds = (markdown, richBlocks = true) => blocks(markdown, richBlocks).map(r => [r.value.kind, r.value.text]);

const wide = '| ' + Array.from({ length: 65 }, (_, i) => 'c' + i).join(' | ') + ' |\n|' + ' --- |'.repeat(65);
const rich = [
  '# Rich',
  '| none | left | center | right |\n| --- | :--- | :---: | ---: |\n| 1 | 2 | 3 | 4 |',
  '| a \\| b | `x\\|y` |\n|-|-|\n| é 🙂 | <b>html</b> |',
  '| a | b |\n| --- | --- |\n| 1 | 2 | 3 | 4 |\n| short |',
  wide + '\n| 1 |',
  '```\n| a | b |\n| --- | --- |\n```',
  'Words with a ref[^1].',
  '[^1]: First body\n    indented more\n\n    after a blank',
  '[^1]: A duplicate label',
  '[^word]: http://example.com',
  '[^has space]: not a footnote',
  '[^' + 'x'.repeat(65) + ']: label too long',
  '> [!WARNING]+ Mind the *step*\n> Body line',
  '> [!faq]- Folded',
  '> [!custom_label] Title\n> body',
  '> [!NOTE]\n>\n> two paragraphs stay quotes',
  '> [!not a label] plain quote',
  '---',
].join('\n\n') + '\n';

const hash = records => Buffer.from(sha256(JSON.stringify(records))).toString('hex');

test('off: the output is byte-identical to the converter before the option (pinned from main)', () => {
  const plan = richBlocks => converter.plan({ space, documents: [doc(rich), doc('| a |\n| - |\n| 1 |', 1)], ...richBlocks });
  const before = plan({});
  assert.deepEqual(plan({ richBlocks: false }), before);
  // Pinned from main before the option; changed only by the .md-less file-name title fallback.
  assert.equal(hash(before.records), '4b61f9d9dc7ea4762da2fb6cd65fd3991a9fdb6c287bc0aa0d7a82bc27446f4f');
  assert.ok(!before.records.some(r => ['table', 'footnoteDefinition', 'callout'].includes(r.value.kind)));
});

test('on: tables are table blocks holding their Markdown exactly, with no facets', () => {
  const out = blocks(rich, true);
  const tables = out.filter(r => r.value.kind === 'table');
  assert.deepEqual(tables.map(r => r.value.text), [
    '| none | left | center | right |\n| --- | :--- | :---: | ---: |\n| 1 | 2 | 3 | 4 |',
    '| a \\| b | `x\\|y` |\n|-|-|\n| é 🙂 | <b>html</b> |',
    '| a | b |\n| --- | --- |\n| 1 | 2 | 3 | 4 |\n| short |',
    wide + '\n| 1 |',
  ]);
  for (const r of tables) assert.equal(r.value.facets, undefined);
  // A table in a fence stays code.
  assert.ok(out.some(r => r.value.kind === 'code' && r.value.text === '| a | b |\n| --- | --- |'));
});

test('on: footnote definitions are kept as written, duplicates and link-like ones too; references stay words', () => {
  const k = kinds(rich);
  assert.deepEqual(k.filter(([kind]) => kind === 'footnoteDefinition').map(([, text]) => text), [
    '[^1]: First body\n    indented more\n\n    after a blank',
    '[^1]: A duplicate label',
    '[^word]: http://example.com',
  ]);
  assert.ok(k.some(([kind, text]) => kind === 'paragraph' && text === 'Words with a ref[^1].'));
  assert.ok(k.some(([kind, text]) => kind === 'paragraph' && text === '[^has space]: not a footnote'));
  assert.ok(k.some(([kind, text]) => kind === 'paragraph' && text.startsWith('[^xxx') && text.endsWith(']: label too long')));
  // A footnote line ends the paragraph above it.
  assert.deepEqual(kinds('Para\n[^n]: note\n'), [['paragraph', 'Para'], ['footnoteDefinition', '[^n]: note']]);
});

test('on: a typed callout keeps its first line; a quote without one, or with more paragraphs, stays a quote', () => {
  const k = kinds(rich);
  assert.deepEqual(k.filter(([kind]) => kind === 'callout').map(([, text]) => text),
    ['[!WARNING]+ Mind the step\nBody line', '[!faq]- Folded', '[!custom_label] Title\nbody']);
  const callout = blocks(rich, true).find(r => r.value.kind === 'callout');
  assert.deepEqual(callout.value.facets, [{ index: { byteStart: 21, byteEnd: 25 }, features: [{ $type: 'ink.fieldnotes.facet#italic' }] }]);
  assert.ok(k.some(([kind, text]) => kind === 'quote' && text === '[!not a label] plain quote'));
  assert.deepEqual(k.filter(([, text]) => /two paragraphs|^\[!NOTE\]$/.test(text)).map(([kind]) => kind), ['quote', 'quote']);
});

test('on: nothing is swallowed, HTML stays text, and block keys stay index-based', () => {
  const on = blocks(rich, true), off = blocks(rich, false);
  for (const r of on) assert.ok(r.value.text.length || r.value.kind === 'divider');
  assert.ok(on.some(r => r.value.text.includes('<b>html</b>')));
  // Same source, same count here: every block keeps the key of its index.
  const table = '| a |\n| - |\n| 1 |\n';
  assert.deepEqual(blocks(table, true).map(r => r.rkey), blocks(table, false).map(r => r.rkey));
  assert.deepEqual(blocks(table, true).map(r => [r.value.kind, r.value.pos]), [['table', 'c000']]);
  // A key depends only on the doc and the block's index, whatever its kind.
  const n = Math.min(on.length, off.length);
  assert.deepEqual(on.slice(0, n).map(r => r.rkey), off.slice(0, n).map(r => r.rkey));
  assert.deepEqual(on.map(r => r.value.pos), on.map((_, j) => 'c0' + '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[Math.floor(j / 62)] + '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[j % 62]));
});

test('on: the size cap still applies before parsing, and a block over the limit fails rather than truncates', () => {
  assert.throws(() => blocks('x'.repeat(524289), true), /Invalid/);
  const big = '| a |\n| - |\n' + ('| ' + 'y'.repeat(98) + ' |\n').repeat(1001);
  assert.throws(() => blocks(big, true), /Invalid/);
  assert.throws(() => converter.plan({ space, documents: [doc('x')], richBlocks: 'yes' }), /Invalid/);
});
