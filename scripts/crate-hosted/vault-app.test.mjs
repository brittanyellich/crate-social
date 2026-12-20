import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { forgetReaderStore, readerDatabase, readerStorageKeys } from '../../web/crate-local/reader-store.js';
import {
  checkGrant, discardSession, grantDays, grantExpired, grantExpiry, grantKey, libraryResolvers, parseSpaceScope,
  persistentKeys, recordGrant, scopeDenied, vaultStorage, verifySession,
} from './vault-app.mjs';
import { vaultReaderScope } from './vault-oauth.mjs';

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const other = 'did:plc:' + 'b'.repeat(24);
const space = (query = 'authority=' + viewer + '&action=read') => 'space:ink.fieldnotes.vault?' + query;
// What a c359beb PDS issues for Crate's request: authority resolved to the
// viewer and the vault's declared collections added, sorted.
const issued = 'atproto ' + space('authority=' + viewer + '&collection=ink.fieldnotes.block&collection=ink.fieldnotes.info&collection=ink.fieldnotes.message&collection=ink.fieldnotes.page&action=read');

test('accepts the grant a PDS issues for the requested scope, in any order', () => {
  for (const scope of [
    issued,
    issued.split(' ').reverse().join(' '),
    vaultReaderScope,
    'atproto ' + space(),
    'atproto ' + space('authority=' + encodeURIComponent(viewer) + '&action=read'),
    'atproto ' + space('authority=' + viewer + '&skey=*&action=read'),
    'atproto space?spaceType=ink.fieldnotes.vault&authority=self&action=read',
    'atproto ' + space('authority=' + viewer + '&collection=*&action=read'),
  ]) assert.deepEqual(checkGrant(scope, viewer), { ok: true }, scope);
});

test('rejects every widening, narrowing or malformed grant', () => {
  const cases = {
    'extra scope': [issued + ' transition:generic', issued + ' repo:*', issued + ' rpc:*?aud=*', issued + ' include:ink.fieldnotes.authFull', issued + ' atproto', issued + ' ', ' ' + issued],
    'two space permissions': ['atproto ' + space() + ' ' + space(), 'atproto ' + space() + ' space:ink.fieldnotes.other?action=read'],
    'missing atproto': [space(), space() + ' ' + space(), 'atprotox ' + space(), 'ATPROTO ' + space()],
    'write or manage actions': ['create', 'update', 'delete', 'read&action=create', 'read&action=delete'].map(a => 'atproto ' + space('authority=' + viewer + '&action=' + a))
      .concat(['atproto ' + space('authority=' + viewer + '&action=read&manage=create'), 'atproto ' + space('authority=' + viewer + '&action=read&manage=delete')]),
    'actions not exactly read': ['atproto ' + space('authority=' + viewer), 'atproto ' + space('authority=' + viewer + '&action=read_self'), 'atproto ' + space('authority=' + viewer + '&action=read&action=read'), 'atproto ' + space('authority=' + viewer + '&action=read&action=read_self'), 'atproto ' + space('authority=' + viewer + '&action=')],
    'wrong nsid': ['atproto space:ink.fieldnotes.vaults?action=read', 'atproto space:ink.fieldnotes?action=read', 'atproto space:*?action=read', 'atproto space:social.crate.experimental.documents?action=read', 'atproto space:INK.fieldnotes.vault?action=read'],
    'wrong authority': ['atproto ' + space('authority=' + other + '&action=read'), 'atproto ' + space('authority=' + viewer + '&authority=' + viewer + '&action=read')],
    'wildcard authority': ['atproto ' + space('authority=*&action=read'), 'atproto ' + space('authority=%2A&action=read')],
    'narrower or unknown parameters': ['atproto ' + space('authority=' + viewer + '&skey=self&action=read'), 'atproto ' + space('authority=' + viewer + '&action=read&extra=1'), 'atproto ' + space('authority=' + viewer + '&collection=not_an_nsid&action=read'),
      'atproto space:ink.fieldnotes.vault?spaceType=ink.fieldnotes.vault&action=read', 'atproto space:ink.fieldnotes.vault%ZZ?action=read', 'atproto spaces:ink.fieldnotes.vault?action=read', 'atproto space'],
    'not a string': [undefined, null, 42],
  };
  for (const [name, scopes] of Object.entries(cases)) {
    for (const scope of scopes) assert.equal(checkGrant(scope, viewer).ok, false, name + ': ' + scope);
  }
  assert.equal(checkGrant(issued, undefined).ok, false, 'no viewer');
  assert.equal(checkGrant(issued, other).ok, false, 'issued for another account');
});

test('parseSpaceScope applies the oauth-scopes defaults', () => {
  assert.deepEqual(parseSpaceScope('space:ink.fieldnotes.vault'), { spaceType: 'ink.fieldnotes.vault', authority: 'self', skey: '*', collection: undefined, action: ['read', 'create', 'update', 'delete'], actionGiven: false, manage: undefined });
  assert.equal(checkGrant('atproto space:ink.fieldnotes.vault', viewer).ok, false, 'a bare grant defaults to read and write');
});

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: key => map.has(key) ? map.get(key) : null,
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: key => void map.delete(key),
  };
}

// The library's own state: its IndexedDB database with a session, and the
// account it last signed in, as @atproto/oauth-client-browser 0.6.1 writes them.
async function libraryState(indexedDB, storage) {
  await new Promise((resolve, reject) => {
    const open = indexedDB.open(readerDatabase, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('session');
    open.onsuccess = () => {
      const tx = open.result.transaction('session', 'readwrite');
      tx.objectStore('session').put({ dpopKey: 'non-extractable', tokenSet: { refresh_token: 'r' } }, viewer);
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = reject;
    };
    open.onerror = reject;
  });
  storage.setItem(readerStorageKeys[0], viewer);
}

const databases = async indexedDB => (await indexedDB.databases()).map(db => db.name);

function fakeSession({ did = viewer, scope = issued, sub = did } = {}) {
  const calls = [];
  return {
    calls,
    did,
    getTokenInfo: async refresh => { calls.push('getTokenInfo:' + refresh); return { scope, sub }; },
    signOut: async () => { calls.push('signOut'); },
  };
}

function fixture() {
  const indexedDB = new IDBFactory();
  const storage = memoryStorage();
  const client = { disposed: 0, dispose: async () => { client.disposed++; } };
  return { indexedDB, storage, client, forget: () => forgetReaderStore({ indexedDB, storage }) };
}

test('a fresh, exact grant is kept and its 14-day expiry recorded', async () => {
  const f = fixture();
  await libraryState(f.indexedDB, f.storage);
  const session = fakeSession();
  const now = Date.parse('2026-12-20T12:00:00Z');
  const result = await verifySession({ session, viewerDid: viewer, ...f, fresh: true, now });
  assert.deepEqual(result, { ok: true, expiresAt: '2027-01-03T12:00:00.000Z' });
  assert.equal(grantDays, 14);
  assert.deepEqual(session.calls, ['getTokenInfo:false']);
  assert.deepEqual(JSON.parse(f.storage.getItem(grantKey)), { expiresAt: '2027-01-03T12:00:00.000Z' });
  assert.equal(grantExpiry(f.storage), '2027-01-03T12:00:00.000Z');
  assert.deepEqual(await databases(f.indexedDB), [readerDatabase]);
  assert.equal(JSON.stringify([...f.storage.map]).includes(viewer), true, 'only the library’s own sign-in key names the account');
  assert.deepEqual([...f.storage.map.keys()].sort(), [readerStorageKeys[0], grantKey].sort());
  const restored = await verifySession({ session: fakeSession(), viewerDid: viewer, ...f, now: now + 1000 });
  assert.deepEqual(restored, { ok: true, expiresAt: '2027-01-03T12:00:00.000Z' }, 'restoring keeps the original expiry');
});

test('a wrong grant or another account is revoked and leaves nothing in storage', async () => {
  for (const [name, session] of [
    ['DID mismatch', fakeSession({ did: other, scope: issued.replaceAll(viewer, other) })],
    ['token for another subject', fakeSession({ sub: other })],
    ['extra scope', fakeSession({ scope: issued + ' transition:generic' })],
    ['write action', fakeSession({ scope: 'atproto ' + space('authority=' + viewer + '&action=read&action=create') })],
    ['token info fails', { ...fakeSession(), getTokenInfo: async () => { throw new Error('offline'); } }],
  ]) {
    const f = fixture();
    await libraryState(f.indexedDB, f.storage);
    const result = await verifySession({ session, viewerDid: viewer, ...f, fresh: true });
    assert.deepEqual(result, { ok: false, error: scopeDenied }, name);
    if (session.calls) assert.ok(session.calls.includes('signOut'), name + ': revoked');
    if (name === 'DID mismatch') assert.ok(!session.calls.includes('getTokenInfo:false'), 'the scope of another account is not even read');
    assert.equal(f.client.disposed, 1, name);
    assert.deepEqual(await databases(f.indexedDB), [], name + ': library database deleted');
    assert.deepEqual([...f.storage.map.keys()], [], name + ': nothing in localStorage');
  }
});

test('revocation failing still clears the store', async () => {
  const f = fixture();
  await libraryState(f.indexedDB, f.storage);
  recordGrant(f.storage);
  await discardSession({ session: { signOut: async () => { throw new Error('network'); } }, client: f.client, forget: f.forget });
  assert.deepEqual(await databases(f.indexedDB), []);
  assert.deepEqual([...f.storage.map.keys()], []);
});

test('signing out of FieldNotes revokes and empties the store', async () => {
  const f = fixture();
  await libraryState(f.indexedDB, f.storage);
  recordGrant(f.storage);
  const session = fakeSession();
  await discardSession({ session, client: f.client, forget: f.forget });
  assert.deepEqual(session.calls, ['signOut']);
  assert.deepEqual(await databases(f.indexedDB), []);
  assert.deepEqual([...f.storage.map.keys()], []);
});

test('disabling the reader (the main app’s forgetReaderStore) empties the store', async () => {
  const f = fixture();
  await libraryState(f.indexedDB, f.storage);
  recordGrant(f.storage);
  f.storage.setItem('crate.unrelated', 'kept');
  await forgetReaderStore({ indexedDB: f.indexedDB, storage: f.storage });
  assert.deepEqual(await databases(f.indexedDB), []);
  assert.deepEqual([...f.storage.map.keys()], ['crate.unrelated']);
  await forgetReaderStore({ indexedDB: f.indexedDB, storage: f.storage });
  await forgetReaderStore({ indexedDB: undefined, storage: undefined });
});

test('the reader-store keys match what the library and the reader write', async () => {
  assert.equal(readerDatabase, '@atproto-oauth-client');
  assert.deepEqual(readerStorageKeys, ['@@atproto/oauth-client-browser(sub)', grantKey]);
  const bundle = await readFile(new URL('./vendor/oauth-client-browser.js', import.meta.url), 'utf8');
  assert.ok(bundle.includes('"@atproto-oauth-client"') || bundle.includes("'@atproto-oauth-client'"), 'library database name');
  assert.ok(bundle.includes('@@atproto/oauth-client-browser'), 'library localStorage namespace');
});

test('delegation tokens and space credentials can never be persisted', () => {
  const storage = memoryStorage();
  assert.deepEqual(persistentKeys, [grantKey]);
  for (const key of ['crate-vault-delegation', 'delegation-token', 'space-credential', 'crate-vault-credential', 'token', '']) {
    assert.throws(() => vaultStorage(storage).set(key, 'secret'), /does not persist/, key);
  }
  assert.equal(storage.map.size, 0);
  vaultStorage(storage).set(grantKey, '{}');
  assert.deepEqual([...storage.map.keys()], [grantKey]);
});

test('library resolvers are explicit', () => {
  assert.deepEqual(libraryResolvers, { handleResolver: 'https://public.api.bsky.app', plcDirectoryUrl: 'https://plc.directory' });
});

test('vault modules have no console, eval, HTML sinks or DID literals', async () => {
  for (const name of ['./vault-app.mjs', './vault-page.mjs', '../../web/crate-local/reader-store.js', './vault-routes.mjs', './vault-fetch.mjs', './vault-render.mjs', './vault-app.test.mjs', './vault-fetch.test.mjs', './vault-signout.test.mjs', './vault-reader-ui.test.mjs', './vault-reader-e2e.test.mjs']) {
    const sink = name === './vault-render.mjs' ? /\beval\b|new Function|outerHTML|insertAdjacentHTML|document\.write/ : /\beval\b|new Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write/;
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    if (!name.endsWith('.test.mjs')) {
      assert.doesNotMatch(source, /\bconsole\./, name);
      // vault-render's single innerHTML is its Trusted Types sink (vault-reader-ui.test.mjs).
      assert.doesNotMatch(source, sink, name);
    }
    assert.doesNotMatch(source, new RegExp('did' + ':(plc|web):[a-z0-9]'), name);
  }
});

test('a restored session past, or without, its 14-day expiry is revoked and cleared', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  for (const [name, setup] of [
    ['expired', storage => recordGrant(storage, now - 14 * 24 * 60 * 60 * 1000)],
    ['no record', () => {}],
    ['malformed record', storage => storage.setItem(grantKey, '{')],
  ]) {
    const f = fixture();
    await libraryState(f.indexedDB, f.storage);
    setup(f.storage);
    const session = fakeSession();
    assert.deepEqual(await verifySession({ session, viewerDid: viewer, ...f, now }), { ok: false, error: grantExpired }, name);
    assert.ok(session.calls.includes('signOut'), name);
    assert.deepEqual(await databases(f.indexedDB), [], name);
    assert.deepEqual([...f.storage.map.keys()], [], name);
  }
});

test('clearing the store does not hang while another tab holds the database open', async () => {
  const f = fixture();
  await libraryState(f.indexedDB, f.storage);
  const other = await new Promise(resolve => { const open = f.indexedDB.open(readerDatabase); open.onsuccess = () => resolve(open.result); });
  await f.forget();
  assert.deepEqual([...f.storage.map.keys()], []);
  const deleted = new Promise(resolve => setTimeout(resolve, 20));
  other.close();
  await deleted;
  assert.deepEqual(await databases(f.indexedDB), [], 'the queued deletion finishes once the other tab closes it');
});
