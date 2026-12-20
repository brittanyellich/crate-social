import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, localPath } from './fieldnotes.mjs';
import { readPages } from '../../web/crate-local/fieldnotes-view.js';
import { createEmptyVault, vaultTarget } from './vault-target.mjs';

const owner = 'did:plc:' + 'a'.repeat(24), other = 'did:plc:' + 'b'.repeat(24);
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
function doc(path, authorDid, markdown) {
  return { uri: space + '/' + authorDid + '/social.crate.experimental.document/3n4tmyebor7v2',
    authorDid, cid: 'bafy' + 'a'.repeat(55), path, markdown, createdAt: '2026-12-01T00:00:00Z' };
}
const first = doc('notes/demo.md', owner, '🍊 **bold** [other](../other.md)');
const second = doc('other.md', other, '## Title\r\n\r\nBody');
const snapshot = { space, documents: [first, second] };

test('one private member vault per owner and source, with no copied permissions', async () => {
  const target = vaultTarget(owner, space, 'Demo');
  // vlpds resolves self to the granting DID in issued scopes.
  assert.equal(target.scope, 'space:ink.fieldnotes.vault?authority=' + owner +
    '&skey=' + target.create.skey + '&collection=ink.fieldnotes.info&action=create&manage=create');
  assert.notEqual(target.space, vaultTarget(owner, space + '2', 'Demo').space);
  assert.equal(target.space, vaultTarget(owner, space, 'Renamed').space);
  assert.throws(() => vaultTarget(other, space, 'Demo'));
  const calls = [];
  await createEmptyVault(owner, space, 'Demo', async (method, args) => {
    calls.push(method);
    if (method.endsWith('createSpace')) {
      assert.equal(args.spaceType, 'ink.fieldnotes.vault');
      assert.equal(args.policy.publicRead, false);
      assert.equal(args.policy.publicWrite, false);
      return { space: target.space };
    }
    assert.equal(args.record.name, 'Demo');
    return { uri: target.space + '/' + owner + '/ink.fieldnotes.info/self', cid: 'fixture' };
  });
  assert.deepEqual(calls, ['com.atproto.space.createSpace', 'com.atproto.space.createRecord']);
  await assert.rejects(createEmptyVault(owner, space, 'Demo', async () => ({ space })), /destination/);
});

test('source identities survive rename and byte offsets follow UTF-8', () => {
  const { records, sources } = plan(snapshot);
  const [a, b] = readPages(records);
  assert.equal(a.rkey, plan({ space, documents: [{ ...first, path: 'rename.md' }] }).sources[0].page);
  assert.equal(sources[1].markdown, second.markdown);
  assert.equal(b.repo, other);
  assert.deepEqual(a.blocks[0].value.facets[0].index, { byteStart: 5, byteEnd: 9 });
  assert.equal(a.blocks[0].value.facets[1].features[0].page, b.rkey);
  assert.equal(b.blocks[0].value.kind, 'heading1');
});

test('reject cross-Space records, conflicting revisions and mistaken author', () => {
  for (const d of [{ ...second, authorDid: owner }, { ...second, path: first.path },
    { ...first, path: 'another.md' }, { ...second, uri: second.uri.replace('/demo/', '/else/') }])
    assert.throws(() => plan({ space, documents: [first, d] }));
});

test('clock, time, writer and deletion converge regardless of delivery order', () => {
  const { records } = plan(snapshot);
  const original = readPages(records)[0].blocks[0];
  const edit = { ...original, repo: other, value: { ...original.value, text: 'edited', facets: [] } };
  const all = [...records, edit];
  assert.equal(readPages(all)[0].blocks[0].repo, other);
  assert.deepEqual(readPages(all), readPages(all.toReversed()));
  edit.value.updatedAt = '2025-01-01T00:00:00Z';
  assert.equal(readPages(all)[0].blocks[0].repo, owner);
  edit.value.clock++;
  edit.value.deleted = true;
  assert.equal(readPages(all)[0].blocks.length, 0);
  assert.equal(readPages(records)[0].blocks[0].repo, owner);
});

const formatted = doc('notes/formatted.md', owner, [
  '# Weekly *plan*', '', '## Goals', '',
  '- one **bold**', '  - nested', '- [ ] open task', '- [x] done task', '',
  '1. first', '2. second', '',
  '> quoted [site](https://example.com)', '',
  '| a | b |', '| - | - |', '| 1 | 2 |', '',
  'See [the part](#goals), [other](../other.md#top) and [gone](missing.md).', '',
  '---', '', '# Later', '',
].join('\n'));

test('first top-level heading names the page; lists, todos, quotes become blocks', () => {
  const { records, sources } = plan({ space, documents: [formatted, second] });
  const [a, b] = readPages(records);
  assert.equal(a.value.title, 'Weekly plan');
  assert.equal(b.value.title, 'other.md');
  const blocks = a.blocks.map(x => x.value);
  assert.deepEqual(blocks.map(x => [x.kind, x.text, x.indent, x.checked]), [
    ['heading1', 'Goals', undefined, undefined],
    ['bullet', 'one bold', undefined, undefined],
    ['bullet', 'nested', 1, undefined],
    ['todo', 'open task', undefined, false],
    ['todo', 'done task', undefined, true],
    ['numbered', 'first', undefined, undefined],
    ['numbered', 'second', undefined, undefined],
    ['quote', 'quoted site', undefined, undefined],
    ['code', '| a | b |\n| - | - |\n| 1 | 2 |', undefined, undefined],
    ['paragraph', 'See the part (#goals), other (../other.md#top) and gone (missing.md).', undefined, undefined],
    ['divider', '', undefined, undefined],
    ['heading1', 'Later', undefined, undefined],
  ]);
  assert.equal(blocks[8].lang, 'markdown');
  assert.deepEqual(blocks[1].facets[0].index, { byteStart: 4, byteEnd: 8 });
  assert.equal(blocks[7].facets[0].features[0].uri, 'https://example.com');
  const [self, link] = blocks[9].facets.filter(f => f.features[0].page);
  assert.equal(self.features[0].page, a.rkey);
  assert.equal(blocks[9].text.slice(self.index.byteStart, self.index.byteEnd), 'the part');
  assert.equal(link.features[0].page, b.rkey);
  assert.equal(blocks[9].text.slice(link.index.byteStart, link.index.byteEnd), 'other');
  assert.equal(sources[0].markdown, formatted.markdown);
  assert.equal(a.repo, owner);
  assert.ok(sources[0].warnings.includes('table kept as Markdown'));
  assert.ok(sources[0].warnings.includes('unresolved link kept as text'));
  assert.ok(sources[0].warnings.includes('link anchor kept as text'));
});

test('warnings from links in the page title are kept', () => {
  const { records, sources } = plan({ space, documents: [doc('t.md', owner, '# See [gone](missing.md)\n\nBody')] });
  assert.equal(readPages(records)[0].value.title, 'See gone (missing.md)');
  assert.deepEqual(sources[0].warnings, ['unresolved link kept as text']);
});

test('lists with unsupported item content keep their exact source', () => {
  const markdown = '- item\n\n  ```\n  code\n  ```\n- [ ] **x** task';
  const { records } = plan({ space, documents: [doc('l.md', owner, markdown + '\n\ntext\n\n- [ **x**] y')] });
  const blocks = readPages(records)[0].blocks.map(x => x.value);
  assert.deepEqual(blocks.map(x => [x.kind, x.text]), [
    ['code', markdown], ['paragraph', 'text'], ['bullet', '[ x] y']]);
  assert.equal(blocks[0].lang, 'markdown');
});

test('literal blocks keep CRLF line endings from the source', () => {
  const table = '| a | b |\r\n| - | - |\r\n| 1 | 2 |';
  const { records } = plan({ space, documents: [doc('c.md', owner, 'x\r\n\r\n' + table + '\r\n\r\ny\r\n')] });
  const blocks = readPages(records)[0].blocks.map(x => x.value);
  assert.deepEqual(blocks.map(x => [x.kind, x.text]), [['paragraph', 'x'], ['code', table], ['paragraph', 'y']]);
});

// Same cases as the app's link resolution (scripts/crate-hosted/doc-links.test.mjs).
test('percent-encoded links: decoded once, malformed or escaping ones never resolve', () => {
  assert.equal(localPath('notes/a.md', 'My%20Doc.md'), 'notes/My Doc.md');
  assert.equal(localPath('notes/a.md', 'caf%C3%A9.md'), 'notes/café.md');
  assert.equal(localPath('notes/a.md', '%2e%2e/projects/foo.md'), 'projects/foo.md');
  assert.equal(localPath('notes/a.md', '%2e%2e/%2e%2e/x.md'), '../x.md');
  assert.equal(localPath('index.md', '%2Fnotes/b.md'), undefined);
  assert.equal(localPath('notes/a.md', 'b.md%3Fx'), undefined);
  assert.equal(localPath('notes/a.md', '%5Cb.md'), undefined);
  assert.equal(localPath('notes/a.md', '%zz.md'), undefined);
  assert.equal(localPath('notes/a.md', 'mailto:x@y'), undefined);
  const docs = [doc('notes/a.md', owner, '# A\n\n[one](<My Doc.md>) [two](../notes/My%20Doc.md) [bad](%zz.md)'),
    doc('notes/My Doc.md', other, '# B')];
  const { records } = plan({ space, documents: docs });
  const target = readPages(records).find(p => p.value.title === 'B');
  const links = records.filter(r => r.value.$type === 'ink.fieldnotes.block')
    .flatMap(r => r.value.facets ?? []).filter(f => f.features[0].page);
  assert.equal(links.length, 2);
  assert.ok(links.every(f => f.features[0].page === target.rkey));
});
