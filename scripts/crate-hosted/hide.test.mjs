import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { remoteIndex } from './crate-index.mjs';
import { createCrateIndexer } from './crate-indexer.mjs';
import { fakeSpaceHost, memoryIndexes, rkey } from './crate-index-fixture.mjs';
import { hideStore } from './owned.mjs';
import { createHostedWorkspace } from './workspace.mjs';

const space = 'at:space/did:plc:owner/social.crate.experimental.documents/team';
const owner = 'did:plc:owner', member = 'did:plc:member', outsider = 'did:plc:outsider';
const roles = { [owner]: { mode: 'owned' }, [member]: { mode: 'invited', write: true } };
const viewer = did => ({ did, session: { did } });

const memoryStorage = () => {
  const rows = new Map();
  return { scoped: (partition, kind) => ({
    async get(id) { return rows.get([partition, kind, id].join('\0')); },
    async set(id, value) { rows.set([partition, kind, id].join('\0'), structuredClone(value)); },
    async del(id) { rows.delete([partition, kind, id].join('\0')); },
    async list() { return []; },
  }) };
};

function setup() {
  const host = fakeSpaceHost();
  const discovery = {
    async check(v, s) { return { crate: s === space && roles[v.did] ? { space, name: 'Team', ...roles[v.did] } : undefined, incomplete: false }; },
    async list(v) { return { crates: roles[v.did] ? [{ space, name: 'Team', ...roles[v.did] }] : [], incomplete: false }; },
  };
  const hides = hideStore(memoryStorage());
  const handleOf = async did => did;
  const indexer = createCrateIndexer({ key: randomBytes(32), call: remoteIndex('http://crate-index.internal', memoryIndexes().fetch), reader: host.reader, log: () => {} });
  const live = createHostedWorkspace({ discovery, reader: host.reader, handleOf, hides });
  const indexed = createHostedWorkspace({ discovery, reader: host.reader, handleOf, hides, indexer, log: () => {} });
  for (const did of [owner, member]) host.allow(space, did);
  const put = (did, path) => {
    const key = rkey();
    host.put(did, key, { path, markdown: 'quarterly roadmap notes', createdAt: '2026-12-01T00:00:00.000Z' });
    return [space, did, 'social.crate.experimental.document', key].join('/');
  };
  return { live, indexed, put };
}

const uris = list => list.map(d => d.uri).sort();

test('the owner hides a member’s document: gone for members on every read path, marked for the owner, and back after unhide', async () => {
  const { live, indexed, put } = setup();
  const spam = put(member, 'junk/spam.md');
  const keep = put(member, 'notes/keep.md');
  await assert.rejects(live.run(viewer(member), 'hide_record', { space, uri: spam }), { status: 403, code: 'not_owner' });
  await assert.rejects(live.run(viewer(outsider), 'hide_record', { space, uri: spam }), { status: 403 });
  await assert.rejects(live.run(viewer(member), 'list_hidden', { space }), { status: 403, code: 'not_owner' });
  await assert.rejects(live.run(viewer(owner), 'hide_record', { space, uri: 'at:space/elsewhere/x' }), { status: 400, code: 'bad_uri' });
  assert.deepEqual(await live.run(viewer(owner), 'hide_record', { space, uri: spam }), { uri: spam, hidden: true });

  for (const workspace of [live, indexed]) {
    assert.deepEqual(uris((await workspace.run(viewer(member), 'list_documents', { space })).documents), [keep]);
    assert.deepEqual(uris((await workspace.run(viewer(member), 'search_crate', { space, query: 'roadmap' })).matches), [keep]);
    await assert.rejects(workspace.run(viewer(member), 'get_record', { space, uri: spam }), { status: 404 });
    const ownerList = (await workspace.run(viewer(owner), 'list_documents', { space })).documents;
    assert.deepEqual(ownerList.filter(d => d.hidden).map(d => d.uri), [spam]);
    assert.equal(ownerList.length, 2);
    assert.equal((await workspace.run(viewer(owner), 'get_record', { space, uri: spam })).hidden, true);
    assert.deepEqual((await workspace.run(viewer(owner), 'search_crate', { space, query: 'roadmap' })).matches.filter(d => d.hidden).map(d => d.uri), [spam]);
  }
  assert.deepEqual(uris((await indexed.run(viewer(member), 'search', { query: 'roadmap' })).matches), [keep]);
  assert.deepEqual(uris((await indexed.run(viewer(owner), 'search', { query: 'roadmap' })).matches), [keep, spam].sort());
  await assert.rejects(live.run(viewer(outsider), 'list_documents', { space }), { status: 403 });

  const hidden = await live.run(viewer(owner), 'list_hidden', { space });
  assert.deepEqual(uris(hidden.documents), [spam]);
  assert.deepEqual(hidden.missing, []);

  await assert.rejects(live.run(viewer(member), 'unhide_record', { space, uri: spam }), { status: 403, code: 'not_owner' });
  assert.deepEqual(await live.run(viewer(owner), 'unhide_record', { space, uri: spam }), { uri: spam, hidden: false });
  for (const workspace of [live, indexed]) {
    assert.deepEqual(uris((await workspace.run(viewer(member), 'list_documents', { space })).documents), [keep, spam].sort());
    assert.equal((await workspace.run(viewer(member), 'get_record', { space, uri: spam })).hidden, undefined);
  }
  assert.deepEqual((await live.run(viewer(owner), 'list_hidden', { space })).documents, []);
});
