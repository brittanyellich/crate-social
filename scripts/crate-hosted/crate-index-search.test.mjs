import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { remoteIndex } from './crate-index.mjs';
import { createCrateIndexer } from './crate-indexer.mjs';
import { fakeSpaceHost, memoryIndexes, rkey } from './crate-index-fixture.mjs';
import { createHostedWorkspace } from './workspace.mjs';

const crate = name => 'at:space/did:plc:owner/social.crate.experimental.documents/' + name;
const [team, side, secret] = ['team', 'side', 'secret'].map(crate);
const alice = 'did:plc:alice';
const bob = 'did:plc:bob';
const outsider = 'did:plc:outsider';
const viewer = did => ({ did, session: { did } });

function setup() {
  const host = fakeSpaceHost();
  const indexes = memoryIndexes();
  const indexer = createCrateIndexer({ key: randomBytes(32), call: remoteIndex('http://crate-index.internal', indexes.fetch), reader: host.reader, log: () => {} });
  const discovery = host.discovery([team, side, secret], { [team]: 'Team', [side]: 'Side', [secret]: 'Secret' });
  const handleOf = async did => did.split(':').pop() + '.test';
  const workspace = createHostedWorkspace({ discovery, reader: host.reader, handleOf, indexer, log: () => {} });
  const live = createHostedWorkspace({ discovery, reader: host.reader, handleOf });
  for (const did of [alice, bob]) { host.allow(team, did); host.allow(side, did); }
  host.allow(secret, alice);
  host.put(alice, rkey(), { path: 'plans/roadmap.md', markdown: 'Planning the Q3 launch.', createdAt: '2026-03-01T00:00:00.000Z' });
  host.put(bob, rkey(), { path: 'notes/standup.md', markdown: 'We discussed the roadmap and planning.', createdAt: '2026-04-01T00:00:00.000Z' });
  host.put(bob, rkey(), { path: 'misc.md', markdown: 'nothing relevant', createdAt: '2026-05-01T00:00:00.000Z' });
  return { host, indexes, workspace, live };
}
const paths = ({ matches }) => matches.map(m => m.path);

test('search_crate answers from the index: words and prefixes, path hits ranked first, same response shape', async () => {
  const { workspace, live } = setup();
  const indexed = await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'roadmap' });
  assert.deepEqual(paths(indexed), ['plans/roadmap.md', 'notes/standup.md']);
  assert.deepEqual(Object.keys(indexed.matches[0]), ['uri', 'cid', 'path', 'createdAt', 'authorDid', 'authorHandle', 'canEdit']);
  const expected = await live.run(viewer(alice), 'search_crate', { space: team, query: 'roadmap' });
  assert.deepEqual(new Set(expected.matches.map(m => JSON.stringify(m))), new Set(indexed.matches.map(m => JSON.stringify(m))));
  assert.deepEqual(paths(await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'plan' })), ['plans/roadmap.md', 'notes/standup.md']);
  assert.deepEqual(paths(await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'planning launch' })), ['plans/roadmap.md']);
  assert.deepEqual(paths(await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'zzz' })), []);
});

test('search: one call across every admitted crate, tagged with the crate', async () => {
  const { host, workspace } = setup();
  host.put(alice, rkey(), { path: 'secret/roadmap.md', markdown: 'x' }); // in every crate's repos; only team/side/secret readers see each
  const result = await workspace.run(viewer(alice), 'search', { query: 'roadmap' });
  assert.equal(result.incomplete, false);
  assert.deepEqual(new Set(result.matches.map(m => m.crateName)), new Set(['Team', 'Side', 'Secret']));
  assert.ok(result.matches.every(m => m.uri.startsWith(m.space + '/')));
  assert.equal((await workspace.run(viewer(alice), 'search', { query: 'roadmap', limit: 2 })).matches.length, 2);
  await assert.rejects(workspace.run(viewer(alice), 'search', { query: ' ' }), { status: 400 });
});

test('privacy: an outsider gets nothing and touches no index', async () => {
  const { workspace, indexes } = setup();
  await workspace.run(viewer(alice), 'search_crate', { space: secret, query: 'roadmap' });
  indexes.calls.length = 0;
  await assert.rejects(workspace.run(viewer(outsider), 'search_crate', { space: secret, query: 'roadmap' }), { status: 403 });
  assert.deepEqual((await workspace.run(viewer(outsider), 'search', { query: 'roadmap' })).matches, []);
  assert.deepEqual(indexes.calls.filter(c => c.op !== 'lost_access'), [], 'no index reads for an outsider');
});

test('privacy: a removed member gets nothing on the very next read', async () => {
  const { host, workspace, indexes } = setup();
  assert.ok((await workspace.run(viewer(bob), 'search', { query: 'roadmap' })).matches.some(m => m.space === side));
  host.deny(side, bob);
  indexes.calls.length = 0;
  await assert.rejects(workspace.run(viewer(bob), 'search_crate', { space: side, query: 'roadmap' }), { status: 403 });
  const global = await workspace.run(viewer(bob), 'search', { query: 'roadmap' });
  assert.ok(global.matches.length > 0 && global.matches.every(m => m.space === team));
  assert.ok(!indexes.calls.some(c => c.space === side && ['search', 'list', 'open'].includes(c.op)), 'the removed crate’s index is never read');
  assert.equal(host.calls.check > 0, true);
});

test('privacy: one viewer’s own (non-writer) documents are never served to another', async () => {
  const { host, workspace } = setup();
  const carol = 'did:plc:carol';
  host.allow(team, carol);
  host.put(carol, rkey(), { path: 'carol/roadmap-draft.md', markdown: 'private draft roadmap' }, { writer: false });
  assert.ok(paths(await workspace.run(viewer(carol), 'search_crate', { space: team, query: 'draft' })).includes('carol/roadmap-draft.md'));
  for (const did of [alice, bob]) {
    assert.deepEqual(paths(await workspace.run(viewer(did), 'search_crate', { space: team, query: 'draft' })), []);
    assert.ok(!(await workspace.run(viewer(did), 'search', { query: 'roadmap' })).matches.some(m => m.authorDid === carol));
    assert.ok(!(await workspace.run(viewer(did), 'list_documents', { space: team })).documents.some(m => m.authorDid === carol));
  }
});

test('access is re-checked on every read', async () => {
  const { host, workspace } = setup();
  await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'roadmap' });
  const before = host.calls.check;
  await workspace.run(viewer(alice), 'search_crate', { space: team, query: 'roadmap' });
  await workspace.run(viewer(alice), 'list_documents', { space: team });
  assert.equal(host.calls.check, before + 2);
  const lists = host.calls.discoveryList ?? 0;
  await workspace.run(viewer(alice), 'search', { query: 'roadmap' });
  assert.equal(host.calls.discoveryList, lists + 1);
});

test('flag off: no search operation, search_crate is the live scan', async () => {
  const { host } = setup();
  const discovery = host.discovery([team]);
  const off = createHostedWorkspace({ discovery, reader: host.reader, handleOf: async d => d });
  await assert.rejects(off.run(viewer(alice), 'search', { query: 'roadmap' }), { status: 400, message: 'Unknown operation.' });
  const a = await off.run(viewer(alice), 'search_crate', { space: team, query: 'oadma' });
  assert.deepEqual(paths(a).sort(), ['notes/standup.md', 'plans/roadmap.md'], 'substring match, as before');
});

test('canEdit agrees across list_documents, search_crate and search for owner, editor and reader, with and without the index', async () => {
  const host = fakeSpaceHost();
  const owner = 'did:plc:owner', editor = 'did:plc:editor', reader = 'did:plc:reader';
  const roles = { [owner]: { mode: 'owned' }, [editor]: { mode: 'invited', write: true }, [reader]: { mode: 'invited' } };
  const base = host.discovery([team], { [team]: 'Team' });
  const as = (did, crate) => crate && { ...crate, ...roles[did] };
  const discovery = {
    async check(v, space) { const r = await base.check(v, space); return { ...r, crate: as(v.did, r.crate) }; },
    async list(v) { const r = await base.list(v); return { ...r, crates: r.crates.map(c => as(v.did, c)) }; },
    forget() {},
  };
  const handleOf = async did => did;
  const indexer = createCrateIndexer({ key: randomBytes(32), call: remoteIndex('http://crate-index.internal', memoryIndexes().fetch), reader: host.reader, log: () => {} });
  const indexed = createHostedWorkspace({ discovery, reader: host.reader, handleOf, indexer, log: () => {} });
  const live = createHostedWorkspace({ discovery, reader: host.reader, handleOf });
  for (const did of [owner, editor, reader]) {
    host.allow(team, did);
    host.put(did, rkey(), { path: did.split(':').pop() + '/roadmap.md', markdown: 'roadmap', createdAt: '2026-06-01T00:00:00.000Z' });
  }
  const edits = matches => Object.fromEntries(matches.map(m => [m.uri, m.canEdit]));
  for (const did of [owner, editor, reader]) {
    for (const workspace of [indexed, live]) {
      const listed = edits((await workspace.run(viewer(did), 'list_documents', { space: team })).documents);
      assert.deepEqual(edits((await workspace.run(viewer(did), 'search_crate', { space: team, query: 'roadmap' })).matches), listed);
      if (workspace === indexed) assert.deepEqual(edits((await workspace.run(viewer(did), 'search', { query: 'roadmap' })).matches), listed);
      const documents = (await workspace.run(viewer(did), 'list_documents', { space: team })).documents;
      assert.deepEqual(documents.filter(d => d.authorDid === did).map(d => d.canEdit), [did !== reader], did);
      assert.equal(Object.values(listed).filter(Boolean).length, did === reader ? 0 : 1);
    }
  }
});
