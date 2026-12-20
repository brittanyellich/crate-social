// Page titles: the leading H1, else frontmatter `title`, else `name`, else the
// file name without `.md`.
import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from './node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from './fieldnotes-core.mjs';
import { sha256 } from '../crate-hosted/vault-migrate-count.mjs';

const owner = 'did:plc:' + 'a'.repeat(24);
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const title = (markdown, path = 'notes/deep/My file.md') => converter.plan({ space, documents: [{
  uri: space + '/' + owner + '/social.crate.experimental.document/3n4tmyebor7v2',
  cid: 'bafy' + 'a'.repeat(55), authorDid: owner, path, markdown, createdAt: '2026-12-01T00:00:00Z',
}] }).records.find(r => r.collection === 'ink.fieldnotes.page' && r.value.title !== undefined && !r.value.folder)?.value.title;

test('the leading H1 wins over frontmatter', () => {
  assert.equal(title('---\ntitle: Front\nname: Nm\n---\n# Heading\n\nx'), 'Heading');
});

test('frontmatter title wins over name, name over the file name', () => {
  assert.equal(title('---\ntitle: Front\nname: Nm\n---\nx'), 'Front');
  assert.equal(title('---\nname: "  Nm  "\n---\nx'), 'Nm');
  assert.equal(title("---\ntitle: '*not* <b>bold</b>'\n---\nx"), '*not* <b>bold</b>');
});

test('empty, non-string, block, repeated or over-cap values are skipped', () => {
  for (const front of ['title: ""', 'title:', 'title: 2024', 'title: true', 'title: 2026-12-01', 'title: [a, b]',
    'title: |\n  block', 'title: a\ntitle: b', "title: '" + 'x'.repeat(3001) + "'"]) {
    assert.equal(title('---\n' + front + '\nname: Nm\n---\nx'), 'Nm', front);
  }
  assert.equal(title('---\ntitle: ""\nname: 7\n---\nx'), 'My file');
  assert.equal(title('---\nother: Not read\n---\nx'), 'My file');
  // Control characters, C1 included, are refused as in aliases.
  for (const c of ['\u0001', '\u007f', '\u0085', '\u009f']) assert.equal(title('---\ntitle: "a' + c + 'b"\n---\nx'), 'My file');
});

test('the file name is the last path segment without .md', () => {
  assert.equal(title('x', 'a/b/c/Note.MD'), 'Note');
  assert.equal(title('x', 'plain.txt'), 'plain.txt');
  assert.equal(title('x', 'a/.md'), '.md');
});

test('frontmatter is otherwise unchanged: title keeps it a yaml block, aliases still read', () => {
  const plan = converter.plan({ space, documents: [{ uri: space + '/' + owner + '/social.crate.experimental.document/3n4tmyebor7v2',
    cid: 'bafy' + 'a'.repeat(55), authorDid: owner, path: 'a.md', markdown: '---\ntitle: T\naliases: [x]\n---\nbody', createdAt: '2026-12-01T00:00:00Z' }] });
  const page = plan.records.find(r => r.value.title === 'T');
  assert.deepEqual(page.value.aliases, ['x']);
  assert.ok(plan.records.some(r => r.value.kind === 'code' && r.value.lang === 'yaml'));
});
