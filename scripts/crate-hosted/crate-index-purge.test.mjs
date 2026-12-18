import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { remoteIndex } from './crate-index.mjs';
import { accessChangedHook, createCrateIndexer, freshMs, lostAccessGraceMs } from './crate-indexer.mjs';
import { fakeSpaceHost, memoryIndexes, rkey } from './crate-index-fixture.mjs';
import { createOAuthStorage } from './oauth-storage.mjs';
import { inviteTtl, ownedStore, ownerActions } from './owned.mjs';
import { createHostedWorkspace } from './workspace.mjs';

const space = 'at:space/did:plc:owner/social.crate.experimental.documents/team';
const owner = 'did:plc:owner';
const friend = 'did:plc:friend';
const agent = 'did:plc:agent';
const viewer = did => ({ did, session: { did } });

function setup() {
  let clock = Date.UTC(2026, 11, 11);
  const now = () => clock;
  const host = fakeSpaceHost();
  const indexes = memoryIndexes({ now });
  const logs = [];
  const indexer = createCrateIndexer({ key: randomBytes(32), call: remoteIndex('http://crate-index.internal', indexes.fetch), reader: (...args) => host.reader(...args), now, log: (...a) => logs.push(a.join(' ')) });
  const discovery = host.discovery([space]);
  const forgotten = [];
  discovery.forget = (s, d) => forgotten.push([s, d]);
  const workspace = createHostedWorkspace({ discovery, reader: host.reader, handleOf: async d => d, indexer, log: (...a) => logs.push(a.join(' ')) });
  for (const did of [owner, friend, agent]) host.allow(space, did);
  return { host, indexes, indexer, discovery, forgotten, workspace, logs, now, advance: ms => { clock += ms; } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('revoke, agent removal and invite expiry purge through the access-cache hook', async () => {
  const t = setup();
  const rows = new Map();
  const backend = {
    async put(p, k, i, e, v) { rows.set(JSON.stringify([p, k, i]), { p, k, i, v }); },
    async get(p, k, i) { return rows.get(JSON.stringify([p, k, i]))?.v; },
    async del(p, k, i) { rows.delete(JSON.stringify([p, k, i])); },
    async list(p, k) { return [...rows.values()].filter(r => r.p === p && r.k === k).map(r => ({ key: r.i, value: r.v })); },
    async clear() {}, async prune() {}, async cap() {}, close() {},
  };
  const store = ownedStore(createOAuthStorage(backend, Buffer.alloc(32, 7)), t.now);
  const session = { async fetchHandler(path, init) { return Response.json(path.endsWith('createSpace') ? { space } : { uri: 'at://x', cid: 'bafy' }); } };
  const actions = ownerActions({ store, now: t.now, isAgentOf: async () => true, accessChanged: accessChangedHook({ discovery: t.discovery, indexer: t.indexer }) });
  await actions.create({ viewer: viewer(owner), session, name: 'Team', kind: 'invite' });

  // Friend and agent aren't writers: their own repos are indexed for them only.
  t.host.put(owner, rkey(), { path: 'o.md', markdown: 'o' });
  t.host.put(friend, rkey(), { path: 'friend-own.md', markdown: 'f' }, { writer: false });
  t.host.put(agent, rkey(), { path: 'agent-own.md', markdown: 'a' }, { writer: false });
  for (const did of [friend, agent]) await t.workspace.run(viewer(did), 'list_documents', { space });
  const repos = () => t.indexes.rows(space, 'repos').map(r => r.repo).sort();
  assert.deepEqual(repos(), [agent, friend, owner]);

  await actions.invite({ viewer: viewer(owner), session, space, recipientDid: friend });
  await actions.revoke({ viewer: viewer(owner), session, space, recipientDid: friend });
  await settle();
  assert.deepEqual(repos(), [agent, owner], 'revoked member’s rows gone');
  assert.ok(t.forgotten.some(([s, d]) => s === space && d === friend), 'access cache purged too');

  await actions.addAgent({ viewer: viewer(owner), session, space, agentDid: agent });
  await actions.revoke({ viewer: viewer(owner), session, space, recipientDid: agent });
  await settle();
  assert.deepEqual(repos(), [owner], 'removed agent’s rows gone');

  const late = 'did:plc:late';
  t.host.allow(space, late);
  t.host.put(late, rkey(), { path: 'late.md', markdown: 'l' }, { writer: false });
  await t.workspace.run(viewer(late), 'list_documents', { space });
  await actions.invite({ viewer: viewer(owner), session, space, recipientDid: late });
  t.advance(inviteTtl + 1);
  const { expired } = await actions.members({ viewer: viewer(owner), session, space });
  await settle();
  assert.deepEqual(expired, [late]);
  assert.deepEqual(repos(), [owner], 'expired invitee’s rows gone');
});

test('a writer who loses access: rows go with the writer set on the next read', async () => {
  const t = setup();
  t.host.put(owner, rkey(), { path: 'o.md', markdown: 'o' });
  t.host.put(friend, rkey(), { path: 'f.md', markdown: 'f' });
  await t.workspace.run(viewer(owner), 'list_documents', { space });
  t.host.deny(space, friend);
  t.host.removeWriter(friend);
  await accessChangedHook({ discovery: t.discovery, indexer: t.indexer })(space, friend);
  await settle();
  // Dirty: refreshed at once, not after 15 s.
  const { documents } = await t.workspace.run(viewer(owner), 'list_documents', { space });
  assert.deepEqual(documents.map(d => d.path), ['o.md']);
  assert.deepEqual(t.indexes.rows(space, 'repos').map(r => r.repo), [owner]);
  await assert.rejects(t.workspace.run(viewer(friend), 'list_documents', { space }), { status: 403 });
});

test('lost access detected at read: erased only after 24 h with no admitted read', async () => {
  const t = setup();
  t.host.put(owner, rkey(), { path: 'o.md', markdown: 'o' });
  await t.workspace.run(viewer(owner), 'list_documents', { space });
  t.host.deny(space, owner);
  await assert.rejects(t.workspace.run(viewer(owner), 'list_documents', { space }), { status: 403 });
  await settle();
  assert.equal(t.indexes.rows(space, 'docs').length, 1, 'kept: someone read it recently');
  t.advance(lostAccessGraceMs + 1);
  await assert.rejects(t.workspace.run(viewer(owner), 'list_documents', { space }), { status: 403 });
  await settle();
  assert.equal(t.indexes.rows(space, 'docs').length, 0);
  assert.equal(t.indexes.rows(space, 'meta').length, 0);
});

test('denials for crates this process never indexed create nothing', async () => {
  const t = setup();
  const other = 'at:space/did:plc:x/social.crate.experimental.documents/probe';
  await assert.rejects(t.workspace.run(viewer('did:plc:outsider'), 'list_documents', { space: other }), { status: 403 });
  await settle();
  assert.equal(t.indexes.objects.size, 0);
});

test('a deleted Space erases its index on refresh', async () => {
  const t = setup();
  t.host.put(owner, rkey(), { path: 'o.md', markdown: 'o' });
  await t.workspace.run(viewer(owner), 'list_documents', { space });
  assert.equal(t.indexes.rows(space, 'docs').length, 1);
  t.host.reader = () => ({ async *writers() { throw Object.assign(new Error('gone'), { error: 'SpaceDeleted' }); } });
  t.advance(freshMs + 1);
  await assert.rejects(t.indexer.ensure(viewer(owner), space), { error: 'SpaceDeleted' });
  assert.equal(t.indexes.rows(space, 'docs').length, 0);
  assert.equal(t.indexes.rows(space, 'meta').length, 0);
});
