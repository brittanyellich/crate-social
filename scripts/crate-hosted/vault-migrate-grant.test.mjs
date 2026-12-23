import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import express from 'express';
import {
  checkMigrateGrant, migrateDatabase, migrateGrant, revokeMigrateGrants, migrateMetadataPath, migrateScope, migrateSpaceScope,
  migrateTokenSpaceScope, migrateVaultKey, migrateStores,
} from './vault-migrate-grant.mjs';
import { vaultClientMetadata, vaultClientMetadataRoutes, vaultMigrateClientMetadata, vaultReaderScope } from './vault-oauth.mjs';
import { readerDatabase } from '../../web/crate-local/reader-store.js';
import { migratePreview } from './vault-migrate-preview.mjs';
import { omitDids } from './vault-app.mjs';
import { allowed, formatSpace, issued, matches, parseSpace, resolve } from './vault-scope-oracle.testlib.mjs';

const owner = 'did:plc:' + 'a'.repeat(24);
const other = 'did:plc:' + 'b'.repeat(24);
const skey = 'vault1';
const app = 'https://crate.example';
const on = { CRATE_VAULT_READER: '1' };

// The vlpds scope oracle (test-only): vault-scope-oracle.testlib.mjs.

test('the requested scope is exact, and no bare or other-vault scope is ever produced', () => {
  assert.equal(migrateScope(skey),
    'atproto space:ink.fieldnotes.vault?authority=self&skey=vault1&action=create&collection=ink.fieldnotes.page&collection=ink.fieldnotes.block');
  for (const bad of [undefined, '', '*', '.', '..', 'a/b', 'a?b', 'a&b', 'a b', 'a%20b', 'é', 'x'.repeat(513)]) {
    assert.throws(() => migrateScope(bad), String(bad));
    assert.throws(() => migrateMetadataPath(bad), String(bad));
  }
  const p = parseSpace(migrateSpaceScope(skey));
  assert.deepEqual(p, { type: 'ink.fieldnotes.vault', authority: 'self', skey, collection: ['ink.fieldnotes.block', 'ink.fieldnotes.page'], action: ['create'], manage: undefined });
});

test('the echoed token scope matches what vlpds builds from the request', () => {
  assert.equal(issued(migrateScope(skey), owner), 'atproto ' + migrateTokenSpaceScope(skey, owner));
  assert.equal(migrateTokenSpaceScope(skey, owner),
    'space:ink.fieldnotes.vault?authority=' + owner + '&skey=vault1&collection=ink.fieldnotes.block&collection=ink.fieldnotes.page&action=create');
});

test('against the scope oracle, the grant creates pages and blocks in its vault and nothing else', () => {
  const token = issued(migrateScope(skey), owner);
  const vault = { type: 'ink.fieldnotes.vault', authority: owner, skey };
  const create = collection => ({ action: 'create', collection });
  assert.equal(allowed(token, vault, create('ink.fieldnotes.page')), true);
  assert.equal(allowed(token, vault, create('ink.fieldnotes.block')), true);
  assert.equal(allowed(token, vault, create('ink.fieldnotes.message')), false);
  assert.equal(allowed(token, vault, create('ink.fieldnotes.info')), false);
  assert.equal(allowed(token, vault, { action: 'update', collection: 'ink.fieldnotes.page' }), false);
  assert.equal(allowed(token, vault, { action: 'delete', collection: 'ink.fieldnotes.page' }), false);
  assert.equal(allowed(token, vault, { read: true }), false);
  assert.equal(allowed(token, vault, { manage: 'update' }), false);
  assert.equal(allowed(token, { ...vault, skey: 'vault2' }, create('ink.fieldnotes.page')), false);
  assert.equal(allowed(token, { ...vault, authority: other }, create('ink.fieldnotes.page')), false);
  // Unresolved self matches nothing (scopes.rs matches doc comment).
  assert.equal(allowed(migrateScope(skey), vault, create('ink.fieldnotes.page')), false);
});

test('token check: exact set and subject only; everything else is refused', () => {
  const ok = scope => checkMigrateGrant({ sub: owner, scope }, { skey, ownerDid: owner }).ok;
  const echoed = migrateTokenSpaceScope(skey, owner);
  assert.equal(ok('atproto ' + echoed), true);
  assert.equal(ok(echoed + ' atproto'), true, 'order-insensitive');
  assert.equal(ok(migrateScope(skey)), true, 'as requested');
  const swap = (from, to) => 'atproto ' + echoed.replace(from, to);
  for (const scope of [
    swap('action=create', 'action=create&action=update'),
    swap('action=create', 'action=create&action=delete'),
    swap('action=create', 'action=read&action=create'),
    swap('&collection=ink.fieldnotes.page', '&collection=ink.fieldnotes.message&collection=ink.fieldnotes.page'),
    swap('&collection=ink.fieldnotes.page', '&collection=ink.fieldnotes.info&collection=ink.fieldnotes.page'),
    swap('&collection=ink.fieldnotes.page', ''),
    swap('collection=ink.fieldnotes.block&', ''),
    swap('skey=vault1', 'skey=vault2'),
    swap('&skey=vault1', ''),
    swap(owner, other),
    swap('action=create', 'action=create&manage=update'),
    'atproto ' + echoed + ' transition:generic',
    'atproto ' + echoed + ' transition:chat.bsky',
    'atproto ' + echoed + ' ' + echoed.replace('vault1', 'vault2'),
    'atproto space:ink.fieldnotes.vault?action=create&collection=ink.fieldnotes.page&collection=ink.fieldnotes.block',
    echoed,
    'atproto',
    '',
  ]) assert.equal(ok(scope), false, scope);
  assert.equal(checkMigrateGrant({ sub: other, scope: 'atproto ' + echoed }, { skey, ownerDid: owner }).reason, 'sub');
  assert.equal(checkMigrateGrant({ sub: owner, scope: 'atproto ' + echoed }, { skey: 'vault2', ownerDid: owner }).ok, false);
});

test('vault keys come only from the owner’s FieldNotes vault refs', () => {
  assert.equal(migrateVaultKey('at:space/' + owner + '/ink.fieldnotes.vault/' + skey, owner), skey);
  for (const ref of ['at:space/' + other + '/ink.fieldnotes.vault/' + skey, 'at:space/' + owner + '/other.type/' + skey,
    'at:space/' + owner + '/ink.fieldnotes.vault/', 'at:space/' + owner + '/ink.fieldnotes.vault/a/b', undefined]) {
    assert.equal(migrateVaultKey(ref, owner), undefined, String(ref));
  }
});

test('the reader’s client metadata is unchanged; the migrate client is distinct and create-only', () => {
  assert.equal(vaultReaderScope, 'atproto space:ink.fieldnotes.vault?authority=self&action=read');
  assert.deepEqual(vaultClientMetadata(app), {
    client_id: app + '/oauth/vault-client-metadata.json',
    client_name: 'Crate vault reader',
    client_uri: app,
    redirect_uris: [app + '/oauth/vault-callback'],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: 'atproto space:ink.fieldnotes.vault?authority=self&action=read',
    token_endpoint_auth_method: 'none',
    dpop_bound_access_tokens: true,
  });
  const migrate = vaultMigrateClientMetadata(app, skey);
  assert.deepEqual(migrate, {
    client_id: app + '/oauth/vault-migrate/vault1/client-metadata.json',
    client_name: 'Crate copy to FieldNotes',
    client_uri: app,
    redirect_uris: [app + '/oauth/vault-migrate/vault1/callback'],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: migrateScope(skey),
    token_endpoint_auth_method: 'none',
    dpop_bound_access_tokens: true,
  });
  assert.notEqual(migrate.client_id, vaultClientMetadata(app).client_id);
  assert.notEqual(migrateDatabase, readerDatabase);
  assert.notEqual(migrateDatabase, '@atproto-oauth-client');
});

async function serve(env) {
  const server = express().use(vaultClientMetadataRoutes({ appOrigin: app, env })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const get = (path, host = 'crate.example') => new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers: { Host: host } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
  return { get, close: () => new Promise(resolve => server.close(resolve)) };
}

test('per-vault metadata: served for a valid key only, behind the reader flag', async () => {
  const { get, close } = await serve(on);
  try {
    const res = await get('/oauth/vault-migrate/vault1/client-metadata.json');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), vaultMigrateClientMetadata(app, skey));
    for (const path of ['/oauth/vault-migrate/%2A/client-metadata.json', '/oauth/vault-migrate/../client-metadata.json',
      '/oauth/vault-migrate/vault1/client-metadata.json?x=1', '/oauth/vault-migrate/a%20b/client-metadata.json', '/oauth/vault-migrate//client-metadata.json']) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get('/oauth/vault-migrate/vault1/client-metadata.json', 'other.example')).status, 404);
  } finally {
    await close();
  }
  const off = await serve({});
  try {
    assert.equal((await off.get('/oauth/vault-migrate/vault1/client-metadata.json')).status, 404);
  } finally {
    await off.close();
  }
});

// A fake OAuth library: the session store is the one migrateGrant hands it.
function fakeKv() {
  const map = new Map();
  return {
    map,
    get: async key => map.get(key),
    set: async (key, value) => { map.set(key, value); },
    del: async key => { map.delete(key); },
    clear: async prefix => { for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key); },
    keys: async () => [...map.keys()],
  };
}
// The session as @atproto/oauth-client builds it: getTokenSet() and its
// server agent, whose request() throws on a network error or a non-2xx answer.
function fakeLib({ tokenScope, sub = owner, revocation = async () => {}, failCallback = false }) {
  const calls = [];
  class OAuthClient {
    static async fetchMetadata({ clientId }) {
      calls.push('metadata ' + clientId);
      return vaultMigrateClientMetadata(app, clientId.split('/')[5]);
    }
    constructor(options) { this.options = options; }
    async authorize(did, { scope }) { calls.push('authorize ' + did + ' ' + scope); return new URL('https://pds.example/oauth/authorize?x'); }
    async callback(params) {
      calls.push('callback ' + params.get('code'));
      if (failCallback) throw new Error('code already used');
      await this.options.sessionStore.set(sub, { ...storeValue, tokenSet: { sub, scope: tokenScope } });
      return { session: this.session() };
    }
    session() {
      const store = this.options.sessionStore;
      return {
        did: sub,
        getTokenInfo: async () => ({ sub, scope: tokenScope }),
        getTokenSet: async () => ({ sub, access_token: 'fixture-access' }),
        server: { request: async (endpoint, body) => { calls.push('revoke'); assert.equal(endpoint, 'revocation'); assert.deepEqual(body, { token: 'fixture-access' }); await revocation(); } },
        signOut: async () => { calls.push('library signOut'); await store.del(sub); },
      };
    }
    async restore(did) {
      if (!(await this.options.sessionStore.get(did))) throw new Error('no session');
      return this.session();
    }
    async revoke(did) { calls.push('library revoke'); await this.options.sessionStore.del(did); }
  }
  return { calls, lib: { OAuthClient, WebcryptoKey: { fromKeypair: async () => ({}) } } };
}
const fakeWin = () => {
  const win = { location: { origin: app, assign: url => { win.assigned = url; } }, crypto: globalThis.crypto };
  return win;
};
const params = new URLSearchParams('code=c1&state=s1');
const storeValue = { tokenSet: {}, dpopKey: { kid: 'k', cryptoKeyPair: {} } };

test('consent asks for the exact scope; a good grant is kept, then revoke clears it everywhere', async () => {
  const { calls, lib } = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner) });
  const kv = fakeKv();
  const win = fakeWin();
  const grant = migrateGrant({ win, lib, kv, ownerDid: owner, skey });
  await grant.begin();
  assert.equal(win.assigned, 'https://pds.example/oauth/authorize?x');
  assert.ok(calls.includes('authorize ' + owner + ' ' + migrateScope(skey)));
  assert.ok(calls.includes('metadata ' + app + '/oauth/vault-migrate/vault1/client-metadata.json'));
  assert.deepEqual(await grant.complete(params), { ok: true });
  assert.ok(await grant.session());
  assert.equal(kv.map.size, 1);
  assert.equal(await grant.revoke(), true, 'the PDS confirmed it');
  assert.ok(calls.includes('revoke'));
  assert.ok(!calls.some(call => call.startsWith('library')), 'not through the library, which hides a failure');
  assert.equal(kv.map.size, 0, 'nothing stored');
  assert.equal(await grant.session(), undefined, 'nothing in memory');
  // A fresh page finds nothing to restore either.
  assert.equal(await migrateGrant({ win, lib, kv, ownerDid: owner, skey }).session(), undefined);
});

test('a widened, narrowed or foreign grant is revoked at once and nothing is kept', async () => {
  const echoed = migrateTokenSpaceScope(skey, owner);
  const cases = [
    ['atproto ' + echoed.replace('action=create', 'action=create&action=update')],
    ['atproto ' + echoed.replace('&collection=ink.fieldnotes.page', '&collection=ink.fieldnotes.message&collection=ink.fieldnotes.page')],
    ['atproto ' + echoed.replace('skey=vault1', 'skey=vault2')],
    ['atproto ' + echoed + ' transition:generic'],
    ['atproto ' + echoed.replace('&collection=ink.fieldnotes.page', '')],
    ['atproto ' + echoed, other],
  ];
  for (const [tokenScope, sub] of cases) {
    const { calls, lib } = fakeLib({ tokenScope, sub });
    const kv = fakeKv();
    const grant = migrateGrant({ win: fakeWin(), lib, kv, ownerDid: owner, skey });
    assert.deepEqual(await grant.complete(params), { ok: false, reason: 'scope', revoked: true }, tokenScope);
    assert.ok(calls.includes('revoke'), tokenScope);
    assert.equal(kv.map.size, 0, tokenScope);
    assert.equal(await grant.session(), undefined, tokenScope);
  }
});

test('each vault’s grant has its own store keys; revoking one leaves the other', async () => {
  const kv = fakeKv();
  const a = migrateStores(kv, 'vault1', {});
  const b = migrateStores(kv, 'vault2', {});
  await a.sessionStore.set(owner, storeValue);
  await b.sessionStore.set(owner, storeValue);
  assert.equal(kv.map.size, 2);
  await kv.clear(a.prefix);
  assert.deepEqual([...kv.map.keys()], ['vault2\nsession\n' + owner]);
});

// Just enough DOM for the grant controls.
function fakeDoc() {
  const byId = new Map();
  const make = tag => ({
    tagName: tag, hidden: false, disabled: false, _text: '', value: '', children: [], listeners: {},
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
    set textContent(v) { this._text = String(v); this.children = []; },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; this._text = ''; },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  });
  return { createElement: make, getElementById(id) { if (!byId.has(id)) byId.set(id, make('div')); return byId.get(id); } };
}

test('the consent button stays disabled unless the configuration, fetched again at the click, is ready', async () => {
  const count = await import('./vault-migrate-count.mjs');
  const ready = { authors: [], authorsValid: true, excludedCrates: ['at:space/' + owner + '/social.crate.experimental.documents/x'], exclusionsValid: true };
  const notReady = { authors: [], authorsValid: true, excludedCrates: [], exclusionsValid: false };
  let config = notReady;
  const begun = [];
  const grantModules = { grant: { migrateGrantFor: ({ skey: k }) => ({ begin: async () => begun.push(k), revoke: async () => {} }) }, lib: {} };
  const crateSpace = 'at:space/' + owner + '/social.crate.experimental.documents/notes';
  const stored = new Map();
  const win = {
    location: { pathname: '/app/vault', origin: app },
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    fetch: async url => ({ ok: true, json: async () => (url === '/app/vault-migration-config' ? config
      : url.endsWith('/list_crates') ? { crates: [{ space: crateSpace, name: 'Notes', mode: 'owned', kind: 'invite', write: true }] } : { documents: [] }) }),
  };
  const page = fakeDoc();
  const preview = migratePreview({ doc: page, win, viewer: { did: owner }, omitDids, modules: { ...count }, grantModules });
  await preview.open();
  preview.setVaults([{ ref: 'at:space/' + owner + '/ink.fieldnotes.vault/vault1', name: 'Notes' }, { ref: 'at:space/' + other + '/ink.fieldnotes.vault/x', name: 'Not mine' }]);
  const allow = page.getElementById('migrate-grant-allow');
  assert.equal(page.getElementById('migrate-grant-target').textContent, '', 'no crate previewed yet');
  // The one crate picker: preview the crate; its target (by name) is shown and stored.
  page.getElementById('migrate-crate').value = '0';
  await page.getElementById('migrate-run').listeners.click[0]();
  assert.match(page.getElementById('migrate-grant-target').textContent, /Target vault: Notes/);
  assert.equal(allow.textContent, 'Allow copying to Notes');
  assert.deepEqual(JSON.parse(stored.get('crate-migrate-vaults')), { [crateSpace]: 'at:space/' + owner + '/ink.fieldnotes.vault/vault1' });
  assert.equal(allow.disabled, true, 'not ready');
  assert.match(page.getElementById('migrate-notes').textContent, /Copy is blocked until the exclusion and author lists are set and valid\./);
  // Even if the button were clicked, the re-fetched configuration decides.
  await allow.listeners.click[0]();
  assert.deepEqual(begun, []);
  assert.equal(allow.disabled, true);
  config = ready;
  await allow.listeners.click[0]();
  assert.deepEqual(begun, ['vault1']);
  assert.equal(allow.disabled, false);
  config = notReady;
  await allow.listeners.click[0]();
  assert.deepEqual(begun, ['vault1'], 'ready at load, not at the click: blocked');
  assert.equal(allow.disabled, true);
  // A target vault that did not open is never reviewed for a copy.
  config = ready;
  preview.setVaults([{ ref: 'at:space/' + owner + '/ink.fieldnotes.vault/vault1', name: 'Untitled vault', unopened: true }]);
  await page.getElementById('migrate-run').listeners.click[0]();
  await page.getElementById('migrate-copy-review').listeners.click[0]();
  assert.match(page.getElementById('migrate-copy-status').textContent, /^Could not open this vault/);
  assert.equal(page.getElementById('migrate-copy-start').disabled, true);
});

test('consent that comes back after sign-out is revoked, and sign-out waits for and reports the answer', async () => {
  const count = await import('./vault-migrate-count.mjs');
  const config = { authors: [], authorsValid: true, excludedCrates: [], exclusionsValid: true };
  for (const here of [true, false]) {
    for (const confirmed of [true, false]) {
      const name = (here ? 'signed out here' : 'signed out elsewhere') + ', ' + (confirmed ? 'confirmed' : 'refused');
      // Like the real grant: revoke() finds nothing, and says so with true,
      // until complete() has kept a session.
      let finishConsent, consentStarted;
      const started = new Promise(resolve => { consentStarted = resolve; });
      const events = [];
      let held = false;
      const late = {
        complete: () => new Promise(resolve => {
          finishConsent = () => { held = true; events.push('consent'); resolve({ ok: true }); };
          consentStarted();
        }),
        revoke: async () => {
          events.push(held ? 'revoke session' : 'revoke nothing');
          if (!held) return true;
          held = false;
          return confirmed;
        },
      };
      const grantModules = { grant: { migrateGrantFor: () => late, revokeMigrateGrants: async () => ({ ended: 0, failed: 0 }) }, lib: {} };
      const win = {
        location: { pathname: '/oauth/vault-migrate/' + skey + '/callback', hash: '#code=c&state=s', origin: app },
        history: { replaceState() {} },
        localStorage: { getItem: () => null, setItem() {} },
        fetch: async url => ({ ok: true, json: async () => (url === '/app/vault-migration-config' ? config : { crates: [] }) }),
      };
      const page = fakeDoc();
      const preview = migratePreview({ doc: page, win, viewer: { did: owner }, omitDids, modules: { ...count }, grantModules, elsewhereMs: 0 });
      const opened = preview.open();
      await started;
      const dropped = preview.drop({ here }).then(ok => { events.push('sign-out done'); return ok; });
      // Sign-out's own revoke comes first and finds nothing yet.
      for (let i = 0; i < 100 && !events.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
      assert.deepEqual(events, ['revoke nothing'], name + ': sign-out waits for the consent');
      finishConsent();
      assert.equal(await dropped, confirmed, name);
      await opened;
      assert.deepEqual(events, ['revoke nothing', 'consent', 'revoke session', 'sign-out done'], name);
      assert.equal(held, false, name);
      assert.doesNotMatch(page.getElementById('migrate-grant-status').textContent, /granted/, name);
    }
  }
});

test('the grant module writes no records, logs nothing and has no HTML sinks', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = (await readFile(new URL('./vault-migrate-grant.mjs', import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|console\.|localStorage|sessionStorage|caches\.|serviceWorker|sendBeacon|xrpc|createSpace|createRecord|putRecord|deleteRecord|applyWrites|fetchHandler/);
});

test('at page load every stored grant but this run’s is revoked and wiped; at sign-out all are', async () => {
  const { calls, lib } = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner) });
  const kv = fakeKv();
  for (const name of ['vault1', 'vault2']) await migrateStores(kv, name, lib).sessionStore.set(owner, storeValue);
  await migrateStores(kv, 'vault2', lib).stateStore.set('s1', storeValue);
  await kv.set('not a vault key', 1);
  assert.deepEqual(await revokeMigrateGrants({ win: fakeWin(), lib, ownerDid: owner, keep: 'vault2', kv }), { ended: 1, failed: 0 });
  assert.equal(calls.filter(call => call === 'revoke').length, 1);
  assert.deepEqual([...kv.map.keys()].sort(), ['vault2\nsession\n' + owner, 'vault2\nstate\ns1']);
  assert.deepEqual(await revokeMigrateGrants({ win: fakeWin(), lib, ownerDid: owner, kv }), { ended: 1, failed: 0 });
  assert.equal(calls.filter(call => call === 'revoke').length, 2);
  assert.equal(kv.map.size, 0);
  // A revocation that fails at the PDS still wipes.
  await migrateStores(kv, 'vault3', lib).sessionStore.set(owner, storeValue);
  const failing = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner), revocation: async () => { throw new TypeError('Failed to fetch'); } }).lib;
  assert.deepEqual(await revokeMigrateGrants({ win: fakeWin(), lib: failing, ownerDid: owner, kv }), { ended: 1, failed: 1 });
  assert.equal(kv.map.size, 0);
});

test('if the stored grants cannot be listed, everything stored is wiped and the failure surfaces', async () => {
  const { lib } = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner) });
  const kv = fakeKv();
  await migrateStores(kv, 'vault1', lib).sessionStore.set(owner, storeValue);
  kv.keys = async () => { throw new Error('idb'); };
  await assert.rejects(revokeMigrateGrants({ win: fakeWin(), lib, ownerDid: owner, kv }), /idb/);
  assert.equal(kv.map.size, 0);
});

test('revoke() reports a PDS that answers 500, throws, or cannot be reached, and wipes this browser either way', async () => {
  const outcomes = [
    ['ok', async () => {}, true],
    ['500', async () => { const error = new Error('OAuthResponseError'); error.status = 500; throw error; }, false],
    ['throw', async () => { throw new Error('boom'); }, false],
    ['network', async () => { throw new TypeError('Failed to fetch'); }, false],
  ];
  for (const [name, revocation, expected] of outcomes) {
    const { lib } = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner), revocation });
    const kv = fakeKv();
    const grant = migrateGrant({ win: fakeWin(), lib, kv, ownerDid: owner, skey });
    assert.deepEqual(await grant.complete(params), { ok: true }, name);
    assert.equal(await grant.revoke(), expected, name);
    assert.equal(kv.map.size, 0, name + ': wiped');
    assert.equal(await grant.session(), undefined, name);
    // Restored from storage on a later load, the same.
    await migrateStores(kv, skey, lib).sessionStore.set(owner, storeValue);
    assert.equal(await migrateGrant({ win: fakeWin(), lib, kv, ownerDid: owner, skey }).revoke(), expected, name + ' (restored)');
    assert.equal(kv.map.size, 0);
  }
  // Nothing stored: nothing to revoke.
  const { lib } = fakeLib({ tokenScope: 'x' });
  assert.equal(await migrateGrant({ win: fakeWin(), lib, kv: fakeKv(), ownerDid: owner, skey }).revoke(), true);
});

test('the failure text names the migrate client as the PDS lists it, and matches Crate’s sign-out text', async () => {
  const { copyAccessText: grantText } = await import('./vault-migrate-grant.mjs');
  const { copyAccessText: signOutText } = await import('../../web/crate-local/reader-store.js');
  assert.deepEqual(grantText, signOutText);
  const name = vaultMigrateClientMetadata(app, skey).client_name;
  assert.equal(name, 'Crate copy to FieldNotes');
  assert.equal(grantText.failed, "Removed from this browser. If '" + name + "' still shows in your PDS's connected apps, revoke it there.");
  assert.equal(grantText.revoked, 'Copy access was revoked.');
});

test('complete() redeems the code at most once, however often it is called', async () => {
  const { calls, lib } = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner) });
  const grant = migrateGrant({ win: fakeWin(), lib, kv: fakeKv(), ownerDid: owner, skey });
  const [a, b] = await Promise.all([grant.complete(params), grant.complete(params)]);
  assert.deepEqual(a, { ok: true });
  assert.equal(b, a);
  assert.deepEqual(await grant.complete(params), { ok: true });
  assert.equal(calls.filter(call => call.startsWith('callback')).length, 1);
  assert.ok(await grant.session());
});

test('a failed callback never wipes a good grant already stored for the vault', async () => {
  const good = 'atproto ' + migrateTokenSpaceScope(skey, owner);
  const kv = fakeKv();
  const first = fakeLib({ tokenScope: good });
  await migrateGrant({ win: fakeWin(), lib: first.lib, kv, ownerDid: owner, skey }).complete(params);
  const again = fakeLib({ tokenScope: good, failCallback: true });
  const grant = migrateGrant({ win: fakeWin(), lib: again.lib, kv, ownerDid: owner, skey });
  assert.deepEqual(await grant.complete(params), { ok: true, kept: true });
  assert.ok(!again.calls.includes('revoke'));
  assert.equal(kv.map.size, 1);
  assert.ok(await grant.session());
});

test('a failed callback over a stored grant that does not check out revokes it at the PDS first', async () => {
  const kv = fakeKv();
  const wide = 'atproto ' + migrateTokenSpaceScope(skey, owner) + ' transition:generic';
  const first = fakeLib({ tokenScope: 'atproto ' + migrateTokenSpaceScope(skey, owner) });
  await migrateGrant({ win: fakeWin(), lib: first.lib, kv, ownerDid: owner, skey }).complete(params);
  const again = fakeLib({ tokenScope: wide, failCallback: true });
  const grant = migrateGrant({ win: fakeWin(), lib: again.lib, kv, ownerDid: owner, skey });
  assert.deepEqual(await grant.complete(params), { ok: false, reason: 'callback', revoked: true });
  assert.ok(again.calls.includes('revoke'));
  assert.equal(kv.map.size, 0);
  const failing = fakeLib({ tokenScope: wide, failCallback: true, revocation: async () => { throw new Error('500'); } });
  await migrateGrant({ win: fakeWin(), lib: first.lib, kv, ownerDid: owner, skey }).complete(params);
  const reported = await migrateGrant({ win: fakeWin(), lib: failing.lib, kv, ownerDid: owner, skey }).complete(params);
  assert.deepEqual(reported, { ok: false, reason: 'callback', revoked: false });
  assert.equal(kv.map.size, 0);
});

test('a failed callback with nothing stored keeps nothing and revokes nothing', async () => {
  const { calls, lib } = fakeLib({ tokenScope: 'x', failCallback: true });
  const kv = fakeKv();
  assert.deepEqual(await migrateGrant({ win: fakeWin(), lib, kv, ownerDid: owner, skey }).complete(params), { ok: false, reason: 'callback' });
  assert.ok(!calls.includes('revoke'));
  assert.equal(kv.map.size, 0);
});
