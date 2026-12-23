import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { announceSignOut, endReaderSession, forgetReaderStore, readerChannel, readerDatabase, revokeTimeoutMs as crateTimeoutMs } from '../../web/crate-local/reader-store.js';
import { channelName, revokeStoredSession, revokeTimeoutMs, signOutText, startVaultApp } from './vault-app.mjs';

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);

test('Crate sign-out tells other tabs, then revokes at the PDS, then clears the store', async () => {
  const order = [];
  await endReaderSession({
    announce: () => order.push('announce'),
    revoke: async () => order.push('revoke'),
    forget: async () => order.push('forget'),
  });
  assert.deepEqual(order, ['announce', 'revoke', 'forget']);
});

test('the reader-disabled path tells other tabs before deleting, and never revokes', async () => {
  const order = [];
  await endReaderSession({ announce: () => order.push('announce'), forget: async () => order.push('forget') });
  assert.deepEqual(order, ['announce', 'forget']);
});

test('a failing or hanging revocation still clears the store', async () => {
  for (const revoke of [async () => { throw new Error('offline'); }, () => new Promise(() => {})]) {
    const order = [];
    await endReaderSession({ announce: () => order.push('announce'), revoke, forget: async () => order.push('forget'), timeoutMs: 5 });
    assert.deepEqual(order, ['announce', 'forget']);
  }
});

test('the broadcast reaches a listening tab before the database is deleted', async () => {
  const indexedDB = new IDBFactory();
  await new Promise(resolve => { const open = indexedDB.open(readerDatabase); open.onsuccess = () => { open.result.close(); resolve(); }; });
  const listener = new BroadcastChannel(readerChannel);
  const heard = new Promise(resolve => listener.addEventListener('message', async ({ data }) => resolve({ data, databases: (await indexedDB.databases()).map(db => db.name) }), { once: true }));
  let deleted = false;
  await endReaderSession({ forget: async () => { await new Promise(resolve => setTimeout(resolve, 20)); deleted = true; await forgetReaderStore({ indexedDB, storage: undefined }); } });
  const message = await heard;
  listener.close();
  assert.deepEqual(message.data, { type: 'signOut' });
  assert.equal(deleted, true);
  assert.deepEqual(message.databases, [readerDatabase], 'the store still existed when the message arrived');
  assert.deepEqual(await indexedDB.databases(), []);
  assert.equal(readerChannel, channelName);
  announceSignOut(class { constructor() { throw new Error('unsupported'); } });
});

test('the main app loads the reader code only for enabled viewers, and revokes before signing out of Crate', async () => {
  const source = await readFile(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
  const imports = source.match(/^import .*$/gm).join('\n');
  assert.doesNotMatch(imports, /vault|oauth-client/, 'no static import of reader code');
  const mentions = source.match(/[^\n]*(vault-app|vault-oauth-client|vault-fetch)[^\n]*/g);
  assert.deepEqual(mentions, ["const endVaultReader = () => endReaderSession(vaultReaderEnabled ? { revoke: () => import('/app/vault-app.js').then(app => app.revokeStoredSession({ viewerDid: vaultReaderDid })) } : {});"]);
  assert.match(source, /vaultReaderEnabled = hosted && viewer\.features\?\.vaultReader === true;/);
  const signOut = source.slice(source.indexOf("element('sign-out').addEventListener"));
  const handler = signOut.slice(0, signOut.indexOf('}));'));
  assert.ok(handler.indexOf('await endVaultReader();') !== -1);
  assert.ok(handler.indexOf('await endVaultReader();') < handler.indexOf("fetch('/oauth/logout'"), 'revoke while the gated reader code can still load');
  assert.doesNotMatch(source, /forgetReaderStore/, 'every clear goes through endReaderSession, which announces first');
});

test('revokeStoredSession revokes only the signing-out viewer’s session, then closes the library', async () => {
  const other = 'did:plc:' + 'b'.repeat(24);
  const order = [];
  const sessions = { [viewer]: { did: viewer, signOut: async () => order.push('signOut:viewer') }, [other]: { did: other, signOut: async () => order.push('signOut:other') } };
  const client = {
    restore: async (sub, refresh) => { order.push('restore:' + (sub === viewer ? 'viewer' : sub) + ':' + refresh); if (!sessions[sub]) throw new Error('none'); return sessions[sub]; },
    dispose: async () => order.push('dispose'),
  };
  await revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => client });
  assert.deepEqual(order, ['restore:viewer:false', 'signOut:viewer', 'dispose']);
  order.length = 0;
  delete sessions[viewer];
  await assert.rejects(revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => client }));
  assert.deepEqual(order, ['restore:viewer:false', 'dispose'], 'another account’s stored session is never revoked or used');
  order.length = 0;
  await revokeStoredSession({ viewerDid: undefined, win: {}, load: async () => { order.push('load'); return client; } });
  assert.deepEqual(order, [], 'no viewer, nothing loaded');
});

function fakePage({ pathname = '/oauth/vault-callback', viewerBody = { did: viewer, features: { vaultReader: true } }, client } = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '', addEventListener() {}, setAttribute() {} });
    return elements.get(id);
  };
  const replaced = [];
  const posted = [];
  const storage = new Map();
  const win = {
    location: { pathname, origin: 'https://crate.example' },
    history: { replaceState: (_s, _t, url) => replaced.push(url) },
    fetch: async () => ({ ok: Boolean(viewerBody), json: async () => viewerBody }),
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    indexedDB: new IDBFactory(),
    BroadcastChannel: class { postMessage(message) { posted.push(message); } addEventListener() {} },
  };
  const forgotten = [];
  const readerStore = async () => ({ forgetReaderStore: async () => { forgotten.push(posted.length); } });
  return { doc: { getElementById: element }, win, elements, replaced, posted, forgotten, readerStore, load: async () => client };
}

const baseClient = overrides => ({
  initCallback: async () => ({ session: { did: viewer, getTokenInfo: async () => ({ sub: viewer, scope: 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&action=read' }), signOut: async () => {} } }),
  initRestore: async () => undefined,
  dispose: async () => {},
  signInRedirect: async () => {},
  ...overrides,
});

test('every callback outcome replaces the callback URL', async () => {
  const outcomes = {
    granted: { client: baseClient() },
    'scope denied': { client: baseClient({ initCallback: async () => ({ session: { did: viewer, getTokenInfo: async () => ({ sub: viewer, scope: 'atproto transition:generic' }), signOut: async () => {} } }) }) },
    'callback error': { client: baseClient({ initCallback: async () => { throw new Error('access_denied'); } }) },
    'not signed in to Crate': { viewerBody: null, client: baseClient() },
    'library fails to load': { client: null },
  };
  for (const [name, options] of Object.entries(outcomes)) {
    const page = fakePage(options);
    const load = options.client ? page.load : async () => { throw new Error('load'); };
    await startVaultApp({ doc: page.doc, win: page.win, load, readerStore: page.readerStore }).catch(() => {});
    assert.deepEqual(page.replaced, ['/app/vault'], name);
    if (name === 'scope denied' || name === 'callback error') {
      assert.deepEqual(page.forgotten, [1], name + ': other tabs told before the store was cleared');
      assert.deepEqual(page.posted, [{ type: 'signOut' }]);
    }
  }
  const restore = fakePage({ pathname: '/app/vault', client: baseClient() });
  await startVaultApp({ doc: restore.doc, win: restore.win, load: restore.load, readerStore: restore.readerStore });
  assert.deepEqual(restore.replaced, [], 'the reader page itself is left alone');
});

test('Crate sign-out revokes every stored migration grant with the reader’s, and clears both stores', async () => {
  const seen = [];
  const migrate = async () => ({ lib: 'lib', grant: { revokeMigrateGrants: async options => { seen.push(options.ownerDid + ' ' + options.lib + ' ' + ('keep' in options)); } } });
  const client = { restore: async () => undefined, dispose: async () => {} };
  await revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => client, migrate });
  assert.deepEqual(seen, [viewer + ' lib false']);
  const source = await readFile(new URL('../../web/crate-local/reader-store.js', import.meta.url), 'utf8');
  assert.match(source, /forget = forgetVaultStores/);
  assert.match(source, /forgetVaultStores = \(\) => Promise\.all\(\[forgetReaderStore\(\), forgetMigrateStore\(\)\]\)/);
  assert.match(source, /migrateDatabase = 'crate-vault-migrate-oauth'/);
});

test('if the reader’s library fails to load, the migration grants are still revoked before the stores are cleared', async () => {
  let done = false;
  const migrate = async () => ({ lib: {}, grant: { revokeMigrateGrants: async () => { await new Promise(r => setTimeout(r, 20)); done = true; } } });
  await assert.rejects(revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => { throw new Error('offline'); }, migrate }), /offline/);
  assert.equal(done, true);
});

test('Crate sign-out reports whether the PDS confirmed the copy grants revoked, and the sign-in page says so', async () => {
  const quiet = { announce: () => {}, forget: async () => {} };
  const outcome = migrate => endReaderSession({ ...quiet, revoke: async () => ({ migrate }) });
  assert.equal(await outcome({ ended: 2, failed: 0 }), 'revoked');
  assert.equal(await outcome({ ended: 2, failed: 1 }), 'failed');
  assert.equal(await outcome({ ended: 0, failed: 0 }), undefined, 'none held: nothing to say');
  assert.equal(await outcome(undefined), 'failed', 'could not revoke at all');
  assert.equal(await endReaderSession({ ...quiet, revoke: async () => { throw new Error('offline'); } }), 'failed');
  assert.equal(await endReaderSession({ ...quiet, revoke: () => new Promise(() => {}), timeoutMs: 5 }), 'failed', 'a timeout is not a confirmation');
  assert.equal(await endReaderSession(quiet), undefined, 'reader disabled');

  const client = { restore: async () => undefined, dispose: async () => {} };
  const ended = result => async () => ({ lib: {}, grant: { revokeMigrateGrants: async () => result } });
  assert.deepEqual(await revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => client, migrate: ended({ ended: 1, failed: 1 }) }), { migrate: { ended: 1, failed: 1 } });
  assert.deepEqual(await revokeStoredSession({ viewerDid: viewer, win: {}, load: async () => client, migrate: async () => { throw new Error('x'); } }), { migrate: undefined });

  const source = await readFile(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
  const signOut = source.slice(source.indexOf("element('sign-out').addEventListener"));
  assert.match(signOut.slice(0, signOut.indexOf('}));')), /const copyAccess = await endVaultReader\(\);\n.*\n  if \(Object\.hasOwn\(copyAccessText, copyAccess \?\? ''\)\) try \{ sessionStorage\.setItem\('crate\.copyAccess', copyAccess\); \} catch \{\}/);
  assert.match(source, /element\('login-error'\)\.textContent = copyAccessText\[copyAccess\];/);
});

// The reader's own sign-out button, with the PDS answers given.
async function readerSignOut({ request = async () => {}, stored = async () => ({ ended: 0, failed: 0 }), held = async () => true, session = {}, timeoutMs = 20 } = {}) {
  const order = [];
  const page = fakePage({ pathname: '/app/vault' });
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {}, replaceChildren() {}, append() {}, querySelectorAll: () => [] });
    return elements.get(id);
  };
  page.win.BroadcastChannel = class { postMessage() { order.push('broadcast'); } addEventListener() {} };
  page.win.localStorage.setItem('crate-vault-grant', JSON.stringify({ expiresAt: new Date(Date.now() + 864e5).toISOString() }));
  const restored = {
    did: viewer,
    getTokenInfo: async () => ({ sub: viewer, scope: 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&action=read' }),
    getTokenSet: async () => ({ access_token: 'reader-access' }),
    server: { request: async (endpoint, body) => { order.push(endpoint + ' ' + body.token); return request(); } },
    signOut: async () => { order.push('library signOut'); },
    ...session,
  };
  await startVaultApp({
    doc: { getElementById, createElement: () => ({}) }, win: page.win, timeoutMs,
    load: async () => baseClient({ initRestore: async () => ({ session: restored }), dispose: async () => order.push('dispose') }),
    readerStore: async () => ({ forgetReaderStore: async () => order.push('forget reader'), forgetMigrateStore: async () => order.push('forget copy') }),
    modules: async () => ({ listVaults: async () => [] }),
    preview: async () => ({ migratePreview: () => ({ open() {}, setVaults() {}, drop: options => { order.push('stop copy ' + options.here); return held(); } }) }),
    migrateGrant: async () => ({ lib: {}, grant: { revokeMigrateGrants: async options => { order.push('sweep ' + (options.ownerDid === viewer) + ' ' + ('keep' in options)); return stored(); } } }),
  });
  assert.equal(elements.get('vault-connected').hidden, false);
  await elements.get('vault-signout').listeners.click();
  return { order, text: elements.get('vault-status').textContent };
}

test('reader sign-out stops a copy, tells other tabs, revokes both accesses and only then says so', async () => {
  const { order, text } = await readerSignOut();
  assert.deepEqual(order.slice(0, 2), ['stop copy true', 'broadcast']);
  assert.ok(order.includes('revocation reader-access') && order.includes('sweep true false'));
  assert.equal(order.includes('library signOut'), false, 'revoked once');
  assert.deepEqual(order.filter(step => /dispose|forget/.test(step)), ['dispose', 'forget reader', 'forget copy']);
  assert.equal(text, signOutText.revoked);
});

test('reader sign-out never says revoked unless the PDS confirmed both the reader’s and the copy’s access', async () => {
  const refused = async () => { throw new Error('refused'); };
  const hangs = () => new Promise(() => {});
  for (const [name, options] of Object.entries({
    'reader revocation fails': { request: refused },
    'reader revocation times out': { request: hangs },
    'no session agent to confirm with': { session: { server: undefined } },
    'held copy access not confirmed': { held: async () => false },
    'held copy access times out': { held: hangs },
    'held copy access throws': { held: refused },
    'stored copy access not confirmed': { stored: async () => ({ ended: 1, failed: 1 }) },
    'stored copy access times out': { stored: hangs },
    'stored copy access throws': { stored: refused },
  })) {
    const { order, text } = await readerSignOut(options);
    assert.equal(text, signOutText.failed, name);
    assert.deepEqual(order.filter(step => /forget/.test(step)), ['forget reader', 'forget copy'], name + ': cleared here anyway');
  }
  assert.doesNotMatch(signOutText.failed, /revoked/);
  assert.equal(revokeTimeoutMs, crateTimeoutMs);
  const { vaultClientMetadata, vaultMigrateClientMetadata } = await import('./vault-oauth.mjs');
  assert.ok(signOutText.failed.includes("'" + vaultClientMetadata('https://crate.example').client_name + "'"));
  assert.ok(signOutText.failed.includes("'" + vaultMigrateClientMetadata('https://crate.example', 'self').client_name + "'"));
});
