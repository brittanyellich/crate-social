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
    ['paragraph', 'See the part, other (../other.md#top) and gone (missing.md).', undefined, undefined],
    ['divider', '', undefined, undefined],
    ['heading1', 'Later', undefined, undefined],
  ]);
  assert.equal(blocks[8].lang, 'markdown');
  assert.deepEqual(blocks[1].facets[0].index, { byteStart: 4, byteEnd: 8 });
  assert.equal(blocks[7].facets[0].features[0].uri, 'https://example.com');
  const [self, link] = blocks[9].facets.filter(f => f.features[0].page);
  assert.equal(self.features[0].page, a.rkey);
  assert.equal(self.features[0].block, a.blocks[0].rkey);
  assert.equal(link.features[0].block, undefined);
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

const convert = markdown => {
  const { records, sources } = plan({ space, documents: [doc('f.md', owner, markdown)] });
  const [p] = readPages(records);
  return { page: p.value, blocks: p.blocks.map(b => b.value), warnings: sources[0].warnings };
};

test('frontmatter: aliases become page aliases, the title still comes from the first heading', () => {
  const forms = {
    '---\naliases: [One, "Two", \'Three\', It\'s]\n---\n# Title\n\nBody\n': ['One', 'Two', 'Three', "It's"],
    '---\r\naliases:\r\n  - One # note\r\n  - "Two: 2"\r\n---\r\n# Title\r\n\r\nBody\r\n': ['One', 'Two: 2'],
    '---\naliases:\n- One\n\n- One\n...\n# Title\n\nBody\n': ['One'],
    '---\naliases: Single alias\n---\n# Title\n\nBody\n': ['Single alias'],
  };
  for (const [markdown, aliases] of Object.entries(forms)) {
    const r = convert(markdown);
    assert.equal(r.page.title, 'Title', markdown);
    assert.deepEqual(r.page.aliases, aliases, markdown);
    assert.deepEqual(r.blocks.map(b => [b.kind, b.text]), [['paragraph', 'Body']], markdown);
    assert.deepEqual(r.warnings, [], markdown);
  }
  const none = convert('---\naliases: []\n---\n# Title\n');
  assert.equal(none.page.aliases, undefined);
  assert.deepEqual(none.warnings, ['source only']);
});

test('frontmatter: aliases outside the lexicon limits are dropped with a warning', () => {
  const many = Array.from({ length: 20 }, (_, i) => 'a' + i);
  const r = convert('---\naliases: [' + many.join(', ') + ']\n---\n# T\n\nx\n');
  assert.deepEqual(r.page.aliases, many.slice(0, 16));
  assert.deepEqual(r.warnings, ['alias dropped']);
  const repeated = convert('---\naliases: [' + many.slice(0, 16).join(', ') + ', a0, a15]\n---\nx\n');
  assert.deepEqual(repeated.page.aliases, many.slice(0, 16));
  assert.deepEqual(repeated.warnings, []);
  // 101 graphemes; 100 graphemes but 1800 bytes; 1001 bytes; C0 and C1 controls; 100 graphemes in 200 bytes.
  const long = convert('---\naliases:\n  - ' + 'é'.repeat(101) + '\n  - ' + '👩‍👩‍👧'.repeat(100) +
    '\n  - ' + 'x'.repeat(1001) + '\n  - "a\tb"\n  - "a\u0085b"\n  - ' + 'é'.repeat(100) + '\n---\nx\n');
  assert.deepEqual(long.page.aliases, ['é'.repeat(100)]);
  assert.deepEqual(long.warnings, ['alias dropped']);
  const spaced = convert('---\naliases: [" padded ", "   ", plain  ]\n---\nx\n');
  assert.deepEqual(spaced.page.aliases, [' padded ', 'plain']);
  assert.deepEqual(spaced.warnings, ['alias dropped']);
  const lone = convert('---\naliases: ["\ud800", "x\udc00", "👩‍👩‍👧"]\n---\nx\n');
  assert.deepEqual(lone.page.aliases, ['👩‍👩‍👧']);
  assert.deepEqual(lone.warnings, ['alias dropped']);
});

test('frontmatter: other keys, malformed or hostile YAML stay a yaml code block with a warning', () => {
  const keep = (front, aliases) => {
    const markdown = '---\n' + front + '\n---\n# Title\n\nBody\n';
    const r = convert(markdown);
    assert.equal(r.page.title, 'Title', front);
    assert.deepEqual(r.page.aliases, aliases, front);
    assert.deepEqual(r.blocks.map(b => [b.kind, b.text, b.lang]), [['code', front, 'yaml'], ['paragraph', 'Body', undefined]], front);
    assert.ok(r.warnings.includes('frontmatter not converted'), front);
  };
  keep('aliases: [A]\ntags: [x]', ['A']);
  keep('title: Other', undefined);
  keep('aliases: [A\n  B', undefined);
  keep('aliases:', undefined);
  keep('aliases:\n  # none', undefined);
  keep('aliases: [A, [B]]', undefined);
  keep('aliases: {a: b}', undefined);
  keep('aliases: |\n  A', undefined);
  keep('aliases: [A]\naliases: [B]', undefined);
  keep('aliases:\n  - A\n    - B', undefined);
  keep('aliases:\n  - A\n  B', undefined);
  for (const typed of ['true', '1', '-2.5e3', 'null', '~', '0x1F', '+0x1', '0X1', '0o7', '0B1', '.inf', '.NaN', '2026-12-20', '2026-12-20T10:00:00Z'])
    keep('aliases: [ok, ' + typed + ']', undefined);
  keep('aliases: ["a\\nb"]', undefined);
  keep("aliases: ['a''b']", undefined);
  keep('aliases: [x: y]', undefined);
  keep('aliases: not: here', undefined);
  keep('aliases: [a] trailing', undefined);
  keep('aliases: [a #c, b]', undefined);
  keep('aliases:\n\t- tab', undefined);
  // Anchors, references, merge keys and tags are never expanded.
  const bomb = ['a: &a ["x","x","x","x","x","x","x","x","x"]'];
  for (let i = 0; i < 9; i++) bomb.push(String.fromCharCode(98 + i) + ': &' + String.fromCharCode(98 + i) +
    ' [' + Array(9).fill('*' + String.fromCharCode(97 + i)).join(',') + ']');
  keep(bomb.join('\n') + '\naliases: *j', undefined);
  keep('aliases: &x [A]', undefined);
  keep('aliases: [*x]', undefined);
  keep('<<: *base\naliases: [A]', ['A']);
  keep('aliases: !!js/function "function () { return 1 }"', undefined);
  keep('aliases: [!!python/object/apply:os.system ["id"]]', undefined);
  keep('aliases: !<tag:yaml.org,2002:str> A', undefined);
  keep('aliases: [!x A]', undefined);
  keep('aliases: [@x, `y`, %z]', undefined);
});

test('frontmatter: oversize blocks are kept unparsed, and only a leading key block counts', () => {
  const big = 'aliases: [A]\nnote: ' + 'x'.repeat(8200);
  const r = convert('---\n' + big + '\n---\n# Title\n');
  assert.equal(r.page.title, 'Title');
  assert.equal(r.page.aliases, undefined);
  assert.deepEqual(r.blocks.map(b => [b.kind, b.text]), [['code', big]]);
  assert.deepEqual(r.warnings, ['frontmatter not converted']);
  // Beyond one block's size limit it is split, never rejected.
  const huge = 'aliases: [A]\n' + 'é: ' + 'é'.repeat(60000) + '\n' + 'x: y\n'.repeat(5000);
  const split = convert('---\n' + huge + '\n---\n# Title\n');
  assert.equal(split.page.title, 'Title');
  assert.equal(split.page.aliases, undefined);
  assert.deepEqual(split.warnings, ['frontmatter not converted']);
  assert.equal(split.blocks.length, 2);
  assert.ok(split.blocks.every(b => b.lang === 'yaml' && Buffer.byteLength(b.text) <= 100000));
  assert.equal(split.blocks.map(b => b.text).join(''), huge);
  const fits = 'aliases: [A]\n#' + 'x'.repeat(8192 - 23);
  assert.deepEqual(convert('---\n' + fits + '\n---\nx').page.aliases, ['A']);
  assert.equal(convert('---\n' + fits + 'x\n---\nx').page.aliases, undefined);
  // Not frontmatter: a rule and a setext heading, no closing line, or later rules.
  const plain = (markdown, blocks) => {
    const out = convert(markdown);
    assert.equal(out.page.aliases, undefined, markdown);
    assert.deepEqual(out.blocks.map(b => [b.kind, b.text]), blocks, markdown);
    assert.ok(!out.warnings.includes('frontmatter not converted'), markdown);
  };
  plain('---\nText\n---\n', [['divider', ''], ['heading1', 'Text']]);
  // A first line that looks like a key is not enough: every line must fit.
  plain('---\nNote: this is a draft.\n\nSome prose.\n\n---\n\nMore\n',
    [['divider', ''], ['paragraph', 'Note: this is a draft.'], ['paragraph', 'Some prose.'], ['divider', ''], ['paragraph', 'More']]);
  plain('---\naliases: [A]\n> quote\n---\n', [['divider', ''], ['paragraph', 'aliases: [A]'], ['quote', 'quote'], ['divider', '']]);
  plain('---\nNote: ' + 'x'.repeat(9000) + '\nprose\n---\n', [['divider', ''], ['heading1', 'Note: ' + 'x'.repeat(9000) + '\nprose']]);
  plain('---\n\naliases: [A]\n\n---\n', [['divider', ''], ['paragraph', 'aliases: [A]'], ['divider', '']]);
  plain('---\naliases: [A]\nno close\n', [['divider', ''], ['paragraph', 'aliases: [A]\nno close']]);
  plain('x\n\n---\naliases: [A]\n---\n', [['paragraph', 'x'], ['divider', ''], ['heading1', 'aliases: [A]']]);
  plain(' ---\naliases: [A]\n---\n', [['divider', ''], ['heading1', 'aliases: [A]']]);
  const later = convert('---\naliases: [A]\n---\n# T\n\nx\n\n---\n\ny\n');
  assert.deepEqual(later.blocks.map(b => b.kind), ['paragraph', 'divider', 'paragraph']);
});

// Ids follow the app's slug (web/crate-local/doc-links.js): GitHub-style, with
// whitespace runs collapsed and -1, -2 for repeats.
test('heading anchors link to the heading block, matched like the app', () => {
  const target = doc('notes/b.md', other, '# Bee\n\n## Café & Crème!\n\n## Dup\n\n### Dup\n\n> ## Dup\n\n## `x` *y* [z](https://example.com)\n\n## ![alt](p.png)\n\n## Two  Spaces\n\nend');
  const source = doc('notes/a.md', owner, '# A\n\n## Here\n\n' + [
    '[t](b.md#bee)', '[c](b.md#café-crème)', '[ce](b.md#caf%C3%A9-cr%C3%A8me)', '[d0](b.md#dup)', '[d1](b.md#dup-1)',
    '[d2](b.md#dup-2)', '[d3](b.md#dup-3)', '[m](b.md#x-y-z)', '[img](b.md#alt)', '[s](b.md#two-spaces)', '[self](#here)',
    '[case](b.md#DUP)', '[bad](b.md#%zz)', '[empty](b.md#)', '[none](b.md#nowhere)'].join(' '));
  const { records, sources } = plan({ space, documents: [source, target] });
  const [a, b] = readPages(records);
  const heading = text => {
    const found = b.blocks.find(x => x.value.text === text && x.value.kind.startsWith('heading'));
    assert.ok(found, text);
    return found.rkey;
  };
  const [dup2, dup3] = b.blocks.filter(x => x.value.text === 'Dup').map(x => x.rkey).slice(1);
  const links = a.blocks.at(-1).value;
  const got = Object.fromEntries(links.facets.map(f => [links.text.slice(f.index.byteStart, f.index.byteEnd), f.features[0]]));
  assert.ok(Object.values(got).every(f => f.page === (f.block && a.blocks.some(x => x.rkey === f.block) ? a.rkey : b.rkey)));
  assert.equal(got.t.block, undefined); // the title is the page itself
  assert.equal(got.c.block, heading('Café & Crème!'));
  assert.equal(got.ce.block, got.c.block);
  assert.equal(got.d0.block, heading('Dup'));
  assert.equal(got.d1.block, dup2);
  assert.equal(got.d2.block, undefined); // the third Dup is in a quote: an id, but no heading block
  assert.equal(got.d3.block, undefined);
  assert.equal(got.m.block, heading('x y z'));
  assert.equal(got.s.block, heading('Two  Spaces'));
  assert.equal(got.self.block, a.blocks.find(x => x.value.text === 'Here').rkey);
  assert.equal(got.case.block, got.d0.block);
  // An image heading stays literal Markdown, so it has an id but no heading block.
  for (const k of ['img', 'bad', 'empty', 'none', 'd2', 'd3']) assert.equal(got[k].block, undefined, k);
  assert.match(links.text, /^t c ce d0 d1 d2 \(b\.md#dup-2\) d3 \(b\.md#dup-3\) m img \(b\.md#alt\) s self case bad \(b\.md#%25zz\) empty \(b\.md#\) none \(b\.md#nowhere\)$/);
  assert.equal(dup3, undefined);
  assert.ok(sources[0].warnings.includes('link anchor kept as text'));
  const plain = plan({ space, documents: [doc('notes/a.md', owner, '# A\n\n## Here\n\n[self](#here)'), target] });
  assert.ok(!plain.sources[0].warnings.includes('link anchor kept as text'));
});

test('heading anchors skip kept frontmatter blocks and anchored links in titles stay text', () => {
  const target = doc('b.md', other, '---\ntitle: kept\n---\n# [Bee](#sec)\n\n## Sec\n');
  const { records } = plan({ space, documents: [doc('a.md', owner, '[s](b.md#sec)'), target] });
  const [a, b] = readPages(records);
  assert.deepEqual(b.blocks.map(x => x.value.kind), ['code', 'heading1']);
  assert.equal(b.value.title, 'Bee (#sec)');
  assert.equal(a.blocks[0].value.facets[0].features[0].block, b.blocks[1].rkey);
});
