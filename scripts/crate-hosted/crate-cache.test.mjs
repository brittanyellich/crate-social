import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crateCache, idbStore, SCHEMA } from '../../web/crate-local/crate-cache.js';

const memory = () => {
  const map = new Map();
  return {
    map,
    get: async key => structuredClone(map.get(key)),
    put: async (key, value) => void map.set(key, structuredClone(value)),
    del: async key => void map.delete(key),
    keys: async () => [...map.keys()],
    clear: async () => map.clear(),
  };
};
const alice = 'did:plc:alice';
const bob = 'did:plc:bob';
const a = 'at:space/did:plc:o/social.crate.experimental.documents/a';
const b = 'at:space/did:plc:o/social.crate.experimental.documents/b';
const file = { uri: a + '/did:plc:alice/social.crate.experimental.document/3k', cid: 'c', path: 'notes/x.md', authorDid: alice, authorHandle: 'alice.test', canEdit: true, createdAt: '2026-01-01T00:00:00Z' };

test('stores crate list and file metadata per DID, never document content', async () => {
  const store = memory();
  const cache = crateCache(store);
  await cache.claim(alice);
  await cache.saveCrates(alice, [{ space: a, name: 'A', mode: 'owned', kind: 'invite', secret: { x: 1 } }, { space: b, name: 'B', mode: 'invited' }]);
  await cache.saveFiles(alice, a, { canWrite: true, documents: [{ ...file, markdown: '# private' }] });
  assert.deepEqual(await cache.crates(alice), [{ space: a, name: 'A', mode: 'owned', kind: 'invite' }, { space: b, name: 'B', mode: 'invited' }]);
  assert.deepEqual(await cache.files(alice, a), { canWrite: true, documents: [file] });
  assert.equal(JSON.stringify([...store.map.values()]).includes('private'), false);
  assert.equal(await cache.crates(bob), undefined);
  assert.equal(await cache.files(bob, a), undefined);
});

test('another account signing in clears the cache; the same account keeps it', async () => {
  const store = memory();
  const cache = crateCache(store);
  await cache.claim(alice);
  await cache.saveCrates(alice, [{ space: a, name: 'A', mode: 'owned' }]);
  await cache.claim(alice);
  assert.ok(await cache.crates(alice));
  await cache.claim(bob);
  assert.equal(await cache.crates(alice), undefined);
  assert.deepEqual([...store.map.keys()], ['owner']);
  await cache.saveCrates(bob, []);
  await cache.clear();
  assert.equal(store.map.size, 0, 'sign-out clears everything');
});

test('lost access drops a crate; a fresh list drops crates no longer present', async () => {
  const cache = crateCache(memory());
  await cache.claim(alice);
  await cache.saveCrates(alice, [{ space: a, name: 'A', mode: 'owned' }, { space: b, name: 'B', mode: 'owned' }]);
  await cache.saveFiles(alice, a, { canWrite: true, documents: [file] });
  await cache.saveFiles(alice, b, { canWrite: true, documents: [file] });
  await cache.dropCrate(alice, a);
  assert.equal(await cache.files(alice, a), undefined);
  assert.deepEqual((await cache.crates(alice)).map(crate => crate.space), [b]);
  await cache.saveCrates(alice, []);
  assert.equal(await cache.files(alice, b), undefined);
});

test('ignores entries from another schema version', async () => {
  const store = memory();
  const cache = crateCache(store);
  await store.put(alice + '|crates', { v: SCHEMA + 1, data: [{ space: a }] });
  assert.equal(await cache.crates(alice), undefined);
});

test('tolerates IndexedDB being unavailable or failing', async () => {
  assert.equal(idbStore(undefined), undefined);
  const none = crateCache(undefined);
  await none.claim(alice);
  await none.saveCrates(alice, [{ space: a, name: 'A', mode: 'owned' }]);
  assert.equal(await none.crates(alice), undefined);
  const broken = crateCache(new Proxy({}, { get: () => async () => { throw new Error('QuotaExceeded'); } }));
  await broken.claim(alice);
  await broken.saveFiles(alice, a, { documents: [file] });
  assert.equal(await broken.files(alice, a), undefined);
  const throwing = crateCache(idbStore({ open() { throw new Error('SecurityError'); } }));
  assert.equal(await throwing.crates(alice), undefined);
});
