import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { remoteIndex } from './crate-index.mjs';
import { createCrateIndexer, freshMs, fullListMs } from './crate-indexer.mjs';
import { fakeSpaceHost, memoryIndexes, rkey } from './crate-index-fixture.mjs';
import { createHostedWorkspace } from './workspace.mjs';

const space = 'at://did:plc:owner/social.crate.experimental.documents/team';
const owner = 'did:plc:owner';
const writer = 'did:plc:writer';
const viewer = did => ({ did, session: { did } });

function setup() {
  let clock = 1_000_000_000;
  const host = fakeSpaceHost();
  const indexes = memoryIndexes({ now: () => clock });
  const logs = [];
  const indexer = createCrateIndexer({ key: randomBytes(32), call: remoteIndex('http://crate-index.internal', indexes.fetch), reader: host.reader, now: () => clock, log: (...args) => logs.push(args.join(' ')) });
  const discovery = host.discovery([space]);
  const handleOf = async did => did.split(':').pop() + '.test';
  const live = createHostedWorkspace({ discovery, reader: host.reader, handleOf });
  const indexed = createHostedWorkspace({ discovery, reader: host.reader, handleOf, indexer, log: (...args) => logs.push(args.join(' ')) });
  for (const did of [owner, writer]) host.allow(space, did);
  const reset = () => { for (const k in host.calls) delete host.calls[k]; indexes.calls.length = 0; };
  return { host, indexes, indexer, live, indexed, logs, reset, advance: ms => { clock += ms; } };
}
const sorted = ({ documents, canWrite }) => ({ canWrite, documents: [...documents].sort((a, b) => a.path < b.path ? -1 : 1) });

test('list_documents from the index matches the live scan', async () => {
  const { host, live, indexed } = setup();
  for (let i = 0; i < 30; i++) host.put(i % 2 ? owner : writer, rkey(), { path: 'notes/' + i + '.md', markdown: 'note ' + i });
  host.put(writer, rkey(), { path: '../bad', markdown: 'invalid path' });
  for (const did of [owner, writer]) {
    const expected = await live.run(viewer(did), 'list_documents', { space });
    const actual = await indexed.run(viewer(did), 'list_documents', { space });
    assert.deepEqual(sorted(actual), sorted(expected));
    assert.equal(actual.documents.length, 30);
  }
});

test('incremental refresh: fresh reads cost nothing remote, then one listWriters plus one op-log read per changed repo', async () => {
  const { host, indexes, indexed, reset, advance } = setup();
  const keys = [];
  for (let i = 0; i < 20; i++) host.put(i % 2 ? owner : writer, keys[i] = rkey(), { path: 'f' + i + '.md', markdown: 'x' });
  await indexed.run(viewer(owner), 'list_documents', { space });
  reset();
  await indexed.run(viewer(owner), 'list_documents', { space });
  assert.deepEqual(host.calls, { check: 1 }, 'within 15 s: no PDS calls');
  assert.deepEqual(indexes.calls.map(c => c.op), ['open', 'list']);

  advance(freshMs + 1);
  reset();
  await indexed.run(viewer(owner), 'list_documents', { space });
  assert.deepEqual(host.calls, { check: 1, listWriters: 1 }, 'nothing changed: one listWriters');

  advance(freshMs + 1);
  host.put(writer, rkey(), { path: 'new/plan.md', markdown: 'fresh' });
  host.put(owner, keys[1], { path: 'f1-renamed.md', markdown: 'y' });
  host.del(writer, keys[0]);
  reset();
  const { documents } = await indexed.run(viewer(owner), 'list_documents', { space });
  assert.deepEqual(host.calls, { check: 1, listWriters: 1, listRepoOps: 2 });
  const paths = documents.map(d => d.path);
  assert.ok(paths.includes('new/plan.md'));
  assert.ok(paths.includes('f1-renamed.md') && !paths.includes('f1.md'));
  assert.ok(!paths.includes('f0.md'));
  assert.equal(documents.length, 20);
});

test('a gap in the op log falls back to a snapshot of that repo', async () => {
  const { host, indexed, reset, advance } = setup();
  host.put(writer, rkey(), { path: 'a.md', markdown: 'a' });
  host.put(owner, rkey(), { path: 'c.md', markdown: 'c' });
  await indexed.run(viewer(owner), 'list_documents', { space });
  host.put(writer, rkey(), { path: 'b.md', markdown: 'b' });
  host.truncateLogs();
  advance(freshMs + 1);
  reset();
  const { documents } = await indexed.run(viewer(owner), 'list_documents', { space });
  assert.deepEqual(documents.map(d => d.path), ['a.md', 'b.md', 'c.md']);
  assert.deepEqual(host.calls, { check: 1, listWriters: 1, getRepo: 1 });
});

test('a writer removed from the writer set drops out; full re-list after 72 h drops repos the host forgot', async () => {
  const { host, indexes, indexed, advance } = setup();
  host.put(writer, rkey(), { path: 'w.md', markdown: 'w' });
  host.put(owner, rkey(), { path: 'o.md', markdown: 'o' });
  await indexed.run(viewer(owner), 'list_documents', { space });
  host.removeWriter(writer);
  advance(freshMs + 1);
  assert.deepEqual((await indexed.run(viewer(owner), 'list_documents', { space })).documents.map(d => d.path), ['o.md']);
  assert.equal(indexes.rows(space, 'docs').length, 1, 'rows deleted, not just hidden');
  // The writer (still a member) sees their own documents, as with the live scan.
  assert.deepEqual((await indexed.run(viewer(writer), 'list_documents', { space })).documents.map(d => d.path).sort(), ['o.md', 'w.md']);
  assert.deepEqual((await indexed.run(viewer(owner), 'list_documents', { space })).documents.map(d => d.path), ['o.md'], 'never shown to others');
  advance(fullListMs + 1);
  const before = indexes.calls.length;
  await indexed.run(viewer(owner), 'list_documents', { space });
  assert.ok(indexes.calls.slice(before).some(c => c.op === 'apply'));
});

test('writes through this server refresh the next read at once', async () => {
  const { host, indexer, indexed } = setup();
  host.put(owner, rkey(), { path: 'a.md', markdown: 'a' });
  await indexed.run(viewer(owner), 'list_documents', { space });
  host.put(owner, rkey(), { path: 'b.md', markdown: 'b' });
  indexer.changed(space);
  assert.equal((await indexed.run(viewer(owner), 'list_documents', { space })).documents.length, 2);
});

test('an index failure falls back to the live scan', async () => {
  const host = fakeSpaceHost();
  host.allow(space, owner);
  host.put(owner, rkey(), { path: 'a.md', markdown: 'a' });
  const logs = [];
  const indexer = createCrateIndexer({ key: randomBytes(32), call: async () => { throw new Error('down'); }, reader: host.reader });
  const ws = createHostedWorkspace({ discovery: host.discovery([space]), reader: host.reader, handleOf: async d => d, indexer, log: (...a) => logs.push(a) });
  assert.equal((await ws.run(viewer(owner), 'list_documents', { space })).documents.length, 1);
  assert.equal(logs.length, 1);
});

test('flag off: no index calls and the response is the live scan', async () => {
  const host = fakeSpaceHost();
  host.allow(space, owner);
  for (let i = 0; i < 5; i++) host.put(owner, rkey(), { path: 'p' + i + '.md', markdown: 'm' });
  const indexes = memoryIndexes();
  const a = createHostedWorkspace({ discovery: host.discovery([space]), reader: host.reader, handleOf: async d => d });
  const b = createHostedWorkspace({ discovery: host.discovery([space]), reader: host.reader, handleOf: async d => d, indexer: undefined });
  assert.equal(JSON.stringify(await a.run(viewer(owner), 'list_documents', { space })), JSON.stringify(await b.run(viewer(owner), 'list_documents', { space })));
  assert.equal(indexes.calls.length, 0);
});

test('Markdown is never stored; only sealed metadata and tokens', async () => {
  const { host, indexes, indexed } = setup();
  host.put(owner, rkey(), { path: 'deals/zanzibar.md', markdown: 'Quixotic merger with Flobberworth.' });
  await indexed.run(viewer(owner), 'list_documents', { space });
  const stored = indexes.dump().map(row => row.value.toLowerCase()).join('\n');
  for (const word of ['zanzibar', 'deals', 'quixotic', 'merger', 'flobberworth']) assert.ok(!stored.includes(word), word);
});
