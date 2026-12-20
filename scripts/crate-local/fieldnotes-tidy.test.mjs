// Callout facets and escapes, line ends in table and footnote text, and format
// characters in titles. Our own cases; the callout and line-end rules follow
// montoulieu/fieldnotes d44d6d5 (apps/web/src/server/agent/fromMarkdown.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from './node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from './fieldnotes-core.mjs';
import { sha256 } from '../crate-hosted/vault-migrate-count.mjs';

const owner = 'did:plc:' + 'a'.repeat(24);
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const plan = (markdown, richBlocks = true, path = 'notes/Page.md') => converter.plan({ space, richBlocks, documents: [{
  uri: space + '/' + owner + '/social.crate.experimental.document/3n4tmyebor7v2',
  cid: 'bafy' + 'a'.repeat(55), authorDid: owner, path, markdown, createdAt: '2026-12-01T00:00:00Z',
}] }).records;
const blocks = (markdown, richBlocks) => plan(markdown, richBlocks).filter(r => r.collection === 'ink.fieldnotes.block').map(r => r.value);
const title = (markdown, path) => plan(markdown, false, path).find(r => r.collection === 'ink.fieldnotes.page' && !r.value.folder).value.title;

test('callouts keep inline facets, as FieldNotes callouts are rich text', () => {
  const [b] = blocks('> [!TIP] Try\n> **bold** and [x](https://example.com)\n');
  assert.equal(b.kind, 'callout');
  assert.equal(b.text, '[!TIP] Try\nbold and x');
  assert.deepEqual(b.facets.map(f => f.features[0].$type), ['ink.fieldnotes.facet#bold', 'ink.fieldnotes.facet#link']);
});

test('an escaped header is not a callout, on the source line', () => {
  for (const md of ['> \\[!NOTE]\n> body\n', '> \\[!NOTE] Title\n', '>\\[!tip]\n']) {
    const [b] = blocks(md);
    assert.equal(b.kind, 'quote', md);
    assert.ok(b.text.startsWith('[!'), md);
  }
  assert.equal(blocks('>[!tip]\n')[0].kind, 'callout');
  assert.equal(blocks('   > [!tip] x\n')[0].kind, 'callout');
  // Off, nothing is a callout either way.
  assert.equal(blocks('> [!tip] x\n', false)[0].kind, 'quote');
});

test('table and footnote text have \\n line ends whatever the source used', () => {
  for (const eol of ['\r\n', '\r']) {
    const out = blocks(['| a |', '| - |', '| 1 |', '', '[^n]: one', '    two', ''].join(eol));
    assert.deepEqual(out.map(b => [b.kind, b.text]), [['table', '| a |\n| - |\n| 1 |'], ['footnoteDefinition', '[^n]: one\n    two']], JSON.stringify(eol));
  }
});

test('a title with a format character falls through to the next source', () => {
  const rlo = '\u202e', zwsp = '\u200b', bom = '\ufeff';
  // H1 -> frontmatter title -> name -> file name.
  assert.equal(title('---\ntitle: "Front' + zwsp + '"\nname: Nm\n---\n# Head' + rlo + 'ing\n'), 'Nm');
  assert.equal(title('---\ntitle: Front\n---\n# Head' + rlo + 'ing\n'), 'Front');
  assert.equal(title('# Bad' + bom + '\n'), 'Page');
  // The heading itself is kept as a block, not lost.
  assert.ok(plan('# Bad' + bom + '\n', false).some(r => r.value.kind === 'heading1' && r.value.text === 'Bad' + bom));
  // Joiners stay: emoji sequences need them.
  assert.equal(title('# 👩‍💻 work\n'), '👩‍💻 work');
});

test('the file name, the last source, drops format and control characters and is never empty', () => {
  assert.equal(title('x', 'a/evil' + '\u202e' + 'txt.md'), 'eviltxt');
  assert.equal(title('x', 'a/\u200b\u2066.md'), 'Untitled');
  assert.equal(title('x', 'a/ok\u200dname.md'), 'ok\u200dname');
});
