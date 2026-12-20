import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { reassemble, resolve } from './vault-reassemble.mjs';
import { plan } from '../crate-local/fieldnotes.mjs';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';

const A = 'did:plc:' + 'a'.repeat(24), B = 'did:plc:' + 'b'.repeat(24), C = 'did:plc:' + 'c'.repeat(24);
const P = 'ink.fieldnotes.page', K = 'ink.fieldnotes.block';
const T = '2026-12-01T00:00:00.000Z', T2 = '2026-12-02T00:00:00.000Z';
const pageRec = (repo, value, rkey = 'pg') =>
  ({ repo, rkey, value: { $type: P, title: 'Page', pos: 'a', clock: 1, createdAt: T, updatedAt: T, ...value } });
let n = 0;
const blk = (value, repo = A, rkey = 'b' + String(n++).padStart(3, '0')) =>
  ({ repo, rkey, value: { $type: K, page: 'pg', kind: 'paragraph', text: '', clock: 1, updatedAt: T, ...value } });
const f = (s, e, ...features) => ({ index: { byteStart: s, byteEnd: e }, features });
const ft = (k, extra = {}) => ({ $type: 'ink.fieldnotes.facet#' + k, ...extra });
const render = (blocks, opts = {}) => reassemble({ pages: [pageRec(A)], blocks, page: 'pg', ...opts });

test('version resolution: clock, then updatedAt, then DID sorting last', () => {
  const v = (repo, clock, updatedAt, title) => pageRec(repo, { clock, updatedAt, title });
  assert.equal(resolve([v(A, 2, T, 'hi'), v(B, 1, T2, 'lo')]).get('pg').value.title, 'hi');
  assert.equal(resolve([v(B, 1, T2, 'later'), v(A, 1, T, 'earlier')]).get('pg').value.title, 'later');
  assert.equal(resolve([v(C, 1, T, 'c'), v(A, 1, T, 'a'), v(B, 1, T, 'b')]).get('pg').value.title, 'c');
  assert.equal(resolve([{ uri: `at://${B}/${P}/pg`, rkey: 'pg', value: { clock: 1, updatedAt: T, title: 'uri' } },
    v(A, 1, T, 'a')]).get('pg').value.title, 'uri');
});

test('version resolution compares updatedAt as strings and ignores invalid clocks, like FieldNotes', () => {
  const v = (repo, value, title) => ({ repo, rkey: 'pg', value: { title, ...value } });
  const shown = rs => resolve(rs).get('pg').value.title;
  // Same instant, different offsets: string order decides, not the parsed time.
  assert.equal(shown([v(B, { clock: 1, updatedAt: '2026-01-01T00:00:00Z' }, 'b'),
    v(A, { clock: 1, updatedAt: '2026-01-01T01:00:00+01:00' }, 'a')]), 'a');
  // An unparseable updatedAt still beats a missing one.
  assert.equal(shown([v(B, { clock: 1 }, 'none'), v(A, { clock: 1, updatedAt: 'garbage' }, 'garbage')]), 'garbage');
  for (const [first, second] of [[A, B], [B, A]]) {
    assert.equal(shown([v(first, { clock: 1, updatedAt: '2026-01-01T00:00:00.000Z' }, 'ms'),
      v(second, { clock: 1, updatedAt: '2026-01-01T00:00:00Z' }, 'plain')]), 'plain');
  }
  // A negative clock counts as no clock.
  assert.equal(shown([v(B, { clock: -5, updatedAt: T2 }, 'neg'), v(A, { updatedAt: T }, 'none')]), 'neg');
  assert.equal(shown([v(B, { clock: -5, updatedAt: T }, 'neg'), v(A, { clock: 0, updatedAt: T }, 'zero')]), 'zero');
});

// Our own vectors covering the scenarios of FieldNotes' version-resolution rule.
// [name, [repo, clock, updatedAt, deleted?][], shown repo, deleted]
const X = 'did:plc:' + 'x'.repeat(24), Y = 'did:plc:' + 'y'.repeat(24), Z = 'did:web:z.test';
const VERSION_VECTORS = [
  ['single version', [[Y, 5, '2025-06-10T08:00:00.000Z']], Y, false],
  ['higher clock wins over a later edit', [[Y, 6, '2025-09-01T00:00:00.000Z'], [X, 7, '2025-06-01T00:00:00.000Z']], X, false],
  ['same clock: later updatedAt wins', [[X, 3, '2025-06-01T12:00:00.000Z'], [Y, 3, '2025-06-01T11:59:59.000Z']], X, false],
  ['same clock and time: DID sorting last wins', [[Y, 4, '2025-06-01T00:00:00.000Z'], [X, 4, '2025-06-01T00:00:00.000Z']], Y, false],
  ['tombstone with the highest clock wins and hides', [[Y, 2, '2025-06-03T00:00:00.000Z'], [X, 8, '2025-06-01T00:00:00.000Z', true]], X, true],
  ['tombstone outranked by a newer write', [[X, 10, '2025-07-01T00:00:00.000Z', true], [Y, 11, '2025-06-01T00:00:00.000Z']], Y, false],
  ['three writers', [[Z, 2, '2025-06-01T00:00:00.000Z'], [Y, 2, '2025-06-01T00:00:00.000Z'], [X, 5, '2025-06-01T00:00:00.000Z']], X, false],
];

test('version resolution passes the FieldNotes version-resolution vectors', () => {
  for (const [name, versions, shownRepo, deleted] of VERSION_VECTORS) {
    const recs = versions.map(([repo, clock, updatedAt, del]) =>
      ({ repo, rkey: 'x', value: { clock, updatedAt, ...(del ? { deleted: true } : {}) } }));
    for (const order of [recs, [...recs].reverse()]) {
      const won = resolve(order).get('x');
      assert.equal(won.repo, shownRepo, name);
      assert.equal(won.value.deleted === true, deleted, name);
    }
  }
});

test('deleted page hides it and its blocks; deleted block is hidden', () => {
  const blocks = [blk({ text: 'secret' })];
  assert.equal(reassemble({ pages: [pageRec(A), pageRec(B, { clock: 2, deleted: true })], blocks, page: 'pg' }), null);
  assert.equal(reassemble({ pages: [], blocks, page: 'pg' }), null);
  const r = render([blk({ text: 'keep' }, A, 'x1'), blk({ text: 'gone' }, A, 'x2'),
    blk({ text: 'gone', clock: 2, deleted: true }, B, 'x2'), blk({ text: 'resurrected', clock: 3 }, C, 'x1')]);
  assert.equal(r.markdown, '# Page\n\nresurrected\n');
  assert.doesNotMatch(r.markdown, /gone/);
});

test('blocks order by ASCII pos then rkey, only for this page', () => {
  const r = render([blk({ pos: 'a', text: 'lower' }, A, 'k1'), blk({ pos: 'Z', text: 'upper' }, A, 'k2'),
    blk({ pos: 'a', text: 'tie-first' }, A, 'k0'), blk({ pos: '0', text: 'other', page: 'nope' }, A, 'k3')]);
  assert.equal(r.markdown, '# Page\n\nupper\n\ntie-first\n\nlower\n');
});

test('every block type, indent, and warnings', () => {
  const r = render([
    blk({ pos: '01', kind: 'heading1', text: 'H1' }), blk({ pos: '02', kind: 'heading2', text: 'H2' }),
    blk({ pos: '03', kind: 'heading3', text: 'H3' }),
    blk({ pos: '04', kind: 'bullet', text: 'b' }), blk({ pos: '05', kind: 'bullet', text: 'nested', indent: 1 }),
    blk({ pos: '06', kind: 'todo', text: 'done', checked: true, indent: 2 }),
    blk({ pos: '07', kind: 'todo', text: 'open' }), blk({ pos: '08', kind: 'numbered', text: 'n' }),
    blk({ pos: '09', kind: 'quote', text: 'q1' }), blk({ pos: '10', kind: 'callout', text: 'q2' }),
    blk({ pos: '11', kind: 'divider' }), blk({ pos: '12', kind: 'code', text: 'a ``` b', lang: 'js' }),
    blk({ pos: '13', kind: 'paragraph', text: '# not a heading', indent: 3 }),
    blk({ pos: '14', kind: 'mystery', text: 'odd' }),
  ]);
  assert.equal(r.markdown, '# Page\n\n## H1\n\n### H2\n\n#### H3\n\n- b\n    - nested\n        - [x] done\n- [ ] open\n1. n\n\n' +
    '> q1\n>\n> q2\n\n---\n\n````js\na ``` b\n````\n\n\\# not a heading\n\nodd\n');
  assert.deepEqual(r.warnings.sort(), ['callout rendered as quote', 'indent ignored outside lists',
    'unknown block type shown as paragraph']);
});

test('files warn; aliases, template and bookmarked are not rendered', () => {
  const r = reassemble({ pages: [pageRec(A, { files: [{ name: 'x.png', data: 'AA==' }], aliases: ['alias'],
    template: true, bookmarked: true })], blocks: [], page: 'pg' });
  assert.deepEqual(r, { title: 'Page', markdown: '# Page\n', warnings: ['attachments not shown'] });
});

test('facets: formatting, links, pageLink with block anchor, mentions without DIDs', () => {
  const text = 'bold ital code web Other @alice @bob é';
  const at = s => Buffer.byteLength(text.slice(0, text.indexOf(s)));
  const span = s => [at(s), at(s) + Buffer.byteLength(s)];
  const r = render([blk({ text, facets: [
    f(...span('bold'), ft('bold')), f(...span('ital'), ft('italic')), f(...span('code'), ft('code')),
    f(...span('web'), ft('link', { uri: 'https://example.com/a b' })),
    f(...span('Other'), ft('pageLink', { page: 'p2', block: 'h1' })),
    f(...span('@alice'), ft('mention', { did: A })), f(...span('@bob'), ft('mention', { did: B })),
    f(...span('é'), ft('strikethrough')),
  ] })], { handles: { [A]: 'alice.test' }, pageHref: id => (id === 'p2' ? './other.md' : undefined) });
  assert.equal(r.markdown, '# Page\n\n**bold** *ital* `code` [web](https://example.com/a%20b) [Other](./other.md#block-h1) ' +
    '@alice.test @bob ~~é~~\n');
  assert.doesNotMatch(JSON.stringify(r), /did:/);
  assert.deepEqual(r.warnings, []);
  const typed = 'hi ' + A + ' and *x*';
  const unknown = render([blk({ text: typed, facets: [f(3, 3 + Buffer.byteLength(A), ft('mention', { did: A })), f(typed.length - 3, typed.length, ft('mention', { did: B }))] })]);
  assert.equal(unknown.markdown, '# Page\n\nhi a collaborator and \\*x\\*\n', 'typed text naming a DID is never shown');
  const linked = render([blk({ text: '@al', facets: [f(0, 3, ft('mention', { did: A }))] })], { handles: { [A]: 'alice.test' }, mentionHref: h => '#m-' + h });
  assert.equal(linked.markdown, '# Page\n\n[@alice.test](#m-alice.test)\n');
});

test('bad, crossing, and unknown facets keep the words', () => {
  const r = render([blk({ text: 'abcdef é', facets: [f(0, 4, ft('bold')), f(2, 6, ft('italic')),
    f(7, 8, ft('bold')), f(0, 99, ft('bold')), f(0, 1, ft('sparkle')), f(1, 2, ft('pageLink', { page: 'x', vault: 'v' }))] })]);
  assert.equal(r.markdown, '# Page\n\n**abcd**ef é\n');
  assert.deepEqual(r.warnings.sort(), ['facet with invalid range ignored', 'link to another vault kept as text',
    'overlapping formatting ignored', 'unknown facet kept as text']);
  assert.match(render([blk({ text: 'a*b_[c]' })]).markdown, /a\\\*b\\_\\\[c\\\]/);
});

test('round-trips fieldnotes.mjs conversion of a synthetic document', () => {
  const space = 'at:space/' + A + '/social.crate.experimental.documents/demo';
  const markdown = '# Trip\n\n## Section\n\nSome **bold** and *it* and `code` and ~~gone~~ [site](https://example.com).\n\n' +
    '- one\n    - two\n- [x] done\n- [ ] todo\n\n1. first\n1. second\n\n> quoted\n>\n> again\n\n---\n\n```js\nlet x = 1;\n```\n\n#### Deep\n';
  const conv = md => plan({ space, documents: [{ uri: space + '/' + A + '/social.crate.experimental.document/3n4tmyebor7v2',
    authorDid: A, cid: 'bafy' + 'a'.repeat(55), path: 'trip.md', markdown: md, createdAt: T }] });
  const once = conv(markdown);
  const page = once.sources[0].page;
  const records = once.records.map(r => ({ repo: r.repo, rkey: r.rkey, value: r.value }));
  const out = reassemble({ pages: records.filter(r => r.value.$type === P), blocks: records.filter(r => r.value.$type === K), page });
  assert.deepEqual(out.warnings, []);
  assert.equal(out.title, 'Trip');
  const strip = p => p.records.filter(r => r.value.$type === K).map(({ value: { kind, text, facets, indent, checked, lang } }) =>
    ({ kind, text, facets, indent, checked, lang }));
  assert.deepEqual(strip(conv(out.markdown)), strip(once));
  assert.deepEqual(once.sources[0].warnings, []);
});

test('record text cannot inject Markdown structure or escape link targets', () => {
  const space = 'at:space/' + A + '/social.crate.experimental.documents/demo';
  const conv = md => plan({ space, documents: [{ uri: space + '/' + A + '/social.crate.experimental.document/3n4tmyebor7v2',
    authorDid: A, cid: 'bafy' + 'a'.repeat(55), path: 'x.md', markdown: md, createdAt: T }] });
  const texts = ['safe\n# injected\n- list\n> quote\n---\n2. num\n    code', '1) start', '    indented', '&amp; <b>x</b>', '+ plus', 'a | b\n| - |\n| 1 |', ': term', '  : def', 'x: y'];
  const r = reassemble({ pages: [pageRec(A, { title: 'Title\n\n## Forged' })],
    blocks: texts.map((text, i) => blk({ pos: 'p' + i, text })), page: 'pg' });
  assert.equal(r.markdown.split('\n')[0], '# Title \\#\\# Forged');
  const back = conv(r.markdown).records.filter(x => x.value.$type === K).map(x => [x.value.kind, x.value.text]);
  assert.deepEqual(back, texts.map(t => ['paragraph', t]));
  assert.match(render([blk({ kind: 'heading1', text: 'C #' })]).markdown, /## C \\#\n/);
  const link = render([blk({ text: 'x', facets: [f(0, 1, ft('pageLink', { page: '../../secret', block: 'a/b' }))] })]);
  assert.match(link.markdown, /\[x\]\(\.\/\.\.%2F\.\.%2Fsecret\.md#block-a%2Fb\)/);
});

test('render-only: module has no imports and does no I/O', () => {
  const src = readFileSync(new URL('./vault-reassemble.mjs', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/^\s*import\b|\bimport\s*\(|\bimport\.meta\b|\brequire\s*\(/m.test(src), 'no imports allowed');
  const io = src.match(/\b(console|process|fetch|globalThis|setTimeout|indexer|storage|caches|Buffer|eval|Function)\b/);
  assert.equal(io?.[0], undefined, 'no I/O or ambient globals');
});

test('render-only: nothing in crate-hosted imports the module except its test and the browser reader', () => {
  const dir = new URL('./', import.meta.url);
  const sources = readdirSync(dir, { recursive: true })
    .filter(p => /\.m?[jt]s$/.test(p) && !p.split(/[\\/]/).includes('node_modules'))
    .map(p => [p, readFileSync(new URL(p, dir), 'utf8')]);
  // The only other file that names it is the owner-gated route, which reads its bytes to serve them.
  const naming = sources.filter(([p, src]) => /vault-reassemble/.test(src) && p !== 'vault-reassemble.mjs').map(([p]) => p).sort();
  // The reader page loads it in the browser from its gated path, to render and discard.
  assert.deepEqual(naming, ['markdown-rules.test.mjs', 'vault-app.mjs', 'vault-reader-ui.test.mjs', 'vault-reassemble.test.mjs', 'vault-routes.mjs', 'vault-routes.test.mjs']);
  const importing = sources.filter(([, src]) => /\bimport\b[^;]*vault-reassemble|\bimport\s*\([^)]*vault-reassemble|\brequire\s*\([^)]*vault-reassemble/.test(src)).map(([p]) => p);
  assert.deepEqual(importing.sort(), ['markdown-rules.test.mjs', 'vault-app.mjs', 'vault-reader-ui.test.mjs', 'vault-reassemble.test.mjs']);
  assert.match(sources.find(([p]) => p === 'vault-app.mjs')[1], /import\('\/app\/vault-reassemble\.js'\)/);
});

test('record text renders as the same visible text, with no markup, in the app renderer', () => {
  // Same configuration as web/crate-local/crate.js.
  const md = new MarkdownIt({ html: false });
  const special = '\\`*_[]<>~&|:#+=-!.()';
  const texts = ['\\[here\\](https://evil.example)', '\\*x\\*', '\\\\[x](y)', '[x](y)', '\\_y\\_ \\~\\~z\\~\\~',
    ...[...special].map(c => 'a\\' + c + 'b'), ...[...special].map(c => '\\' + c), '\\|', '\\: term', ': term',
    'a | b\n| - |\n| 1 |', '`code` **b** ![i](x.png) <b>h</b> &amp;', '\\\\\\*mixed\\*\\\\ [\\[a\\]](b) \\: | x\n\\: y'];
  for (const text of texts) {
    const html = md.render(render([blk({ text })]).markdown.split('\n\n').slice(1).join('\n\n'));
    const tags = [...html.matchAll(/<\/?([a-z0-9]+)/g)].map(m => m[1]).filter(t => t !== 'p' && t !== 'br');
    assert.deepEqual(tags, [], JSON.stringify(text) + ' -> ' + html);
    const visible = html.replace(/<br>\n/g, '\n').replace(/<\/?p>\n?/g, '').replace(/\n$/, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.equal(visible, text);
  }
});

test('unconverted frontmatter renders only inside a code block in the app renderer', () => {
  const space = 'at:space/' + A + '/social.crate.experimental.documents/demo';
  const fronts = ['title: <script>alert(1)</script>\naliases: [A]', 'x: "```"\n  ```\n  # not a heading\n  [l](javascript:alert(1))',
    'a: &a [*a]\nb: !!js/function "f"\n<b>h</b>: ~~~', 'k: `x` | y\n- **z**\n  > q\n\t<img src=x>'];
  const md = new MarkdownIt({ html: false });
  for (const front of fronts) {
    const conv = plan({ space, documents: [{ uri: space + '/' + A + '/social.crate.experimental.document/3n4tmyebor7v2',
      authorDid: A, cid: 'bafy' + 'a'.repeat(55), path: 'f.md', markdown: '---\n' + front + '\n---\n# Title\n\nBody\n', createdAt: T }] });
    const records = conv.records.map(r => ({ repo: r.repo, rkey: r.rkey, value: r.value }));
    const out = reassemble({ pages: records.filter(r => r.value.$type === P), blocks: records.filter(r => r.value.$type === K),
      page: conv.sources[0].page });
    const html = md.render(out.markdown);
    const tags = [...html.matchAll(/<\/?([a-z0-9]+)/g)].map(m => m[1]);
    assert.deepEqual(tags, ['h1', 'h1', 'pre', 'code', 'code', 'pre', 'p', 'p'], front + ' -> ' + html);
    const code = /<pre><code class="language-yaml">([\s\S]*)<\/code><\/pre>/.exec(html)[1]
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.equal(code, front + '\n');
    assert.equal(html.replace(/<pre>[\s\S]*<\/pre>\n/, ''), '<h1>Title</h1>\n<p>Body</p>\n');
  }
});

test('heading links round-trip to block anchors and render as plain links in the app renderer', () => {
  const space = 'at:space/' + A + '/social.crate.experimental.documents/demo';
  const d = (path, markdown, k) => ({ uri: space + '/' + A + '/social.crate.experimental.document/3n4tmyebor7v' + k,
    authorDid: A, cid: 'bafy' + 'a'.repeat(55), path, markdown, createdAt: T });
  const conv = plan({ space, documents: [d('a.md', '# A\n\nSee [there](b.md#a-b-b) and [here](#own).\n\n## Own\n', '2'),
    d('b.md', '# B\n\n## A <b>&amp; "b"\n', '3')] });
  const records = conv.records.map(r => ({ repo: r.repo, rkey: r.rkey, value: r.value }));
  const [pa, pb] = conv.sources.map(x => x.page);
  const blocks = records.filter(r => r.value.$type === K);
  const target = blocks.find(r => r.value.page === pb && r.value.kind === 'heading1').rkey;
  const own = blocks.find(r => r.value.page === pa && r.value.kind === 'heading1').rkey;
  const out = reassemble({ pages: records.filter(r => r.value.$type === P), blocks, page: pa });
  assert.deepEqual(out.warnings, []);
  const html = new MarkdownIt({ html: false }).render(out.markdown);
  const tags = [...html.matchAll(/<\/?([a-z0-9]+)/g)].map(m => m[1]);
  assert.deepEqual(tags, ['h1', 'h1', 'p', 'a', 'a', 'a', 'a', 'p', 'h2', 'h2']);
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(hrefs, ['./' + pb + '.md#block-' + target, './' + pa + '.md#block-' + own]);
  assert.match(html, /<p>See <a [^>]*>there<\/a> and <a [^>]*>here<\/a>\.<\/p>/);
});
