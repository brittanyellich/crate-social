import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { resolveLink, headingId, slug } from '../../web/crate-local/doc-links.js';

const paths = new Set(['index.md', 'notes/a.md', 'notes/b.md', 'projects/foo.md', 'notes/My Doc.md', 'notes/café.md']);
const md = new MarkdownIt({ html: false });
// The href the browser sees: markdown-it normalizes (percent-encodes) it.
const href = source => md.parseInline(`[x](${source})`, {})[0].children[0].attrGet('href');

test('same-folder, parent and nested links resolve against the current document', () => {
  assert.deepEqual(resolveLink(href('b.md'), 'notes/a.md', paths), { kind: 'doc', path: 'notes/b.md' });
  assert.deepEqual(resolveLink(href('./b.md'), 'notes/a.md', paths), { kind: 'doc', path: 'notes/b.md' });
  assert.deepEqual(resolveLink(href('../projects/foo.md'), 'notes/a.md', paths), { kind: 'doc', path: 'projects/foo.md' });
  assert.deepEqual(resolveLink(href('notes/a.md'), 'index.md', paths), { kind: 'doc', path: 'notes/a.md' });
  assert.deepEqual(resolveLink(href('<My Doc.md>'), 'notes/a.md', paths), { kind: 'doc', path: 'notes/My Doc.md' });
  assert.deepEqual(resolveLink(href('café.md'), 'notes/a.md', paths), { kind: 'doc', path: 'notes/café.md' });
});

test('anchors: same document and other document', () => {
  assert.deepEqual(resolveLink(href('#Next Steps'.replace(' ', '-')), 'notes/a.md', paths), { kind: 'anchor', anchor: 'Next-Steps' });
  assert.deepEqual(resolveLink(href('b.md#intro'), 'notes/a.md', paths), { kind: 'doc', path: 'notes/b.md', anchor: 'intro' });
  assert.equal(headingId('Next-Steps', new Set()), headingId('next steps', new Set()));
});

test('missing targets degrade to a hint, never a navigation', () => {
  assert.deepEqual(resolveLink(href('nope.md'), 'notes/a.md', paths), { kind: 'missing', path: 'notes/nope.md' });
  assert.deepEqual(resolveLink(href('../../a.md'), 'notes/a.md', paths), { kind: 'missing', path: '../a.md' });
  assert.equal(resolveLink(href('/notes/a.md'), 'index.md', paths).kind, 'missing');
  assert.equal(resolveLink(href('b.md?x=1'), 'notes/a.md', paths).kind, 'missing');
  assert.equal(resolveLink('#', 'notes/a.md', paths).kind, 'missing');
  assert.equal(resolveLink('%E0%A4%A.md', 'notes/a.md', paths).kind, 'missing');
});

test('external links pass through; script URLs never render', () => {
  for (const url of ['https://example.com/a.md', 'mailto:a@b.c', '//example.com/x']) assert.equal(resolveLink(url, 'notes/a.md', paths).kind, 'external');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:x', 'data:text/html,x']) {
    assert.doesNotMatch(md.render(`[x](${bad})`), /href=/);
  }
});

test('heading ids are stable, prefixed and unique', () => {
  const used = new Set();
  assert.equal(headingId('Hello, World!', used), 'h-hello-world');
  assert.equal(headingId('Hello World', used), 'h-hello-world-1');
  assert.equal(headingId('!!!', used), 'h-section');
  assert.equal(slug('  Ünïcode Title  '), 'ünïcode-title');
});

// The Field Notes converter applies the same rule (scripts/crate-local/fieldnotes.test.mjs).
test('percent-encoded links: decoded once, malformed or escaping ones never resolve', () => {
  assert.deepEqual(resolveLink('My%20Doc.md', 'notes/a.md', paths), { kind: 'doc', path: 'notes/My Doc.md' });
  assert.deepEqual(resolveLink('caf%C3%A9.md', 'notes/a.md', paths), { kind: 'doc', path: 'notes/café.md' });
  assert.deepEqual(resolveLink('%2e%2e/projects/foo.md', 'notes/a.md', paths), { kind: 'doc', path: 'projects/foo.md' });
  assert.equal(resolveLink('%2e%2e/%2e%2e/x.md', 'notes/a.md', paths).kind, 'missing');
  assert.equal(resolveLink('%2Fnotes/b.md', 'index.md', paths).kind, 'missing');
  assert.equal(resolveLink('b.md%3Fx', 'notes/a.md', paths).kind, 'missing');
  assert.equal(resolveLink('%5Cb.md', 'notes/a.md', paths).kind, 'missing');
  assert.deepEqual(resolveLink('%zz.md', 'notes/a.md', new Set(['notes/%zz.md'])), { kind: 'missing' });
  assert.deepEqual(resolveLink('b.md#%zz', 'notes/a.md', paths), { kind: 'doc', path: 'notes/b.md', anchor: '%zz' });
});
