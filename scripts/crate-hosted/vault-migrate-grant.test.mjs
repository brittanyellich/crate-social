import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import express from 'express';
import {
  checkMigrateGrant, migrateDatabase, migrateGrant, migrateMetadataPath, migrateScope, migrateSpaceScope,
  migrateTokenSpaceScope, migrateVaultKey, migrateStores,
} from './vault-migrate-grant.mjs';
import { vaultClientMetadata, vaultClientMetadataRoutes, vaultMigrateClientMetadata, vaultReaderScope } from './vault-oauth.mjs';
import { readerDatabase } from '../../web/crate-local/reader-store.js';
import { migratePreview } from './vault-migrate-preview.mjs';
import { omitDids } from './vault-app.mjs';

const owner = 'did:plc:' + 'a'.repeat(24);
const other = 'did:plc:' + 'b'.repeat(24);
const skey = 'vault1';
const app = 'https://crate.example';
const on = { CRATE_VAULT_READER: '1' };

// Test-only oracle: vlpds src/oauth/scopes.rs (667cea1) SPACE parse, format,
// with_resolved_authority and SpacePermission::matches, ported for these
// tests. Nothing here is used by src.
const SPACE_ACTIONS = ['read_self', 'read', 'create', 'update', 'delete'];
const DEFAULT_ACTIONS = ['read', 'create', 'update', 'delete'];
function parseSpace(scope) {
  const match = /^space:([^?]+)(?:\?(.*))?$/.exec(scope);
  if (!match) return undefined;
  const params = new URLSearchParams(match[2] ?? '');
  const one = (name, fallback) => {
    const values = params.getAll(name);
    if (values.length > 1) throw new Error('duplicate ' + name);
    return values[0] ?? fallback;
  };
  const many = name => params.getAll(name);
  let collection = many('collection');
  collection = collection.length ? (collection.includes('*') && collection.length > 1 ? ['*'] : [...new Set(collection)].sort()) : undefined;
  const actions = many('action');
  const action = SPACE_ACTIONS.filter(a => (actions.length ? actions : DEFAULT_ACTIONS).includes(a));
  const manage = many('manage');
  return { type: match[1], authority: one('authority', 'self'), skey: one('skey', '*'), collection, action, manage: manage.length ? manage : undefined };
}
const resolve = (p, did) => ({ ...p, authority: p.authority === 'self' ? did : p.authority });
function formatSpace(p) {
  const params = [];
  if (p.authority !== 'self') params.push(['authority', p.authority]);
  if (p.skey !== '*') params.push(['skey', p.skey]);
  for (const c of p.collection ?? []) params.push(['collection', c]);
  if (!(p.action.length === DEFAULT_ACTIONS.length && DEFAULT_ACTIONS.every(a => p.action.includes(a)))) for (const a of p.action) params.push(['action', a]);
  for (const m of p.manage ?? []) params.push(['manage', m]);
  const query = new URLSearchParams(params).toString().replaceAll('%3A', ':').replaceAll('%2F', '/');
  return 'space:' + p.type + (query ? '?' + query : '');
}
function matches(p, target, access) {
  if (p.type !== '*' && p.type !== target.type) return false;
  if (p.authority !== '*' && p.authority !== target.authority) return false;
  if (p.skey !== '*' && p.skey !== target.skey) return false;
  const has = a => p.action.includes(a);
  if (access.manage) return p.manage?.includes(access.manage) ?? false;
  if (access.read) return has('read');
  return has(access.action) && (p.collection?.some(c => c === '*' || c === access.collection) ?? false);
}
// The token's grant as vlpds builds it (lexicon.rs build_token_scope_cached).
const issued = (scope, did) => scope.split(' ').map(s => (s.startsWith('space:') ? formatSpace(resolve(parseSpace(s), did)) : s)).join(' ');
const allowed = (tokenScope, target, access) =>
  tokenScope.split(' ').filter(s => s.startsWith('space:')).some(s => matches(parseSpace(s), target, access));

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
  };
}
function fakeLib({ tokenScope, sub = owner }) {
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
      await this.options.sessionStore.set(sub, { ...storeValue, tokenSet: { sub, scope: tokenScope } });
      return { session: this.session() };
    }
    session() {
      const store = this.options.sessionStore;
      return {
        did: sub,
        getTokenInfo: async () => ({ sub, scope: tokenScope }),
        signOut: async () => { calls.push('revoke'); await store.del(sub); },
      };
    }
    async restore(did) {
      if (!(await this.options.sessionStore.get(did))) throw new Error('no session');
      return this.session();
    }
    async revoke(did) { calls.push('revoke'); await this.options.sessionStore.del(did); }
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
  await grant.revoke();
  assert.ok(calls.includes('revoke'));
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
    assert.deepEqual(await grant.complete(params), { ok: false, reason: 'scope' }, tokenScope);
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
  const win = {
    location: { pathname: '/app/vault', origin: app },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async url => ({ ok: true, json: async () => (url === '/app/vault-migration-config' ? config : { crates: [] }) }),
  };
  const page = fakeDoc();
  const preview = migratePreview({ doc: page, win, viewer: { did: owner }, omitDids, modules: { ...count }, grantModules });
  await preview.open();
  preview.setVaults([{ ref: 'at:space/' + owner + '/ink.fieldnotes.vault/vault1', name: 'Notes' }, { ref: 'at:space/' + other + '/ink.fieldnotes.vault/x', name: 'Not mine' }]);
  const select = page.getElementById('migrate-grant-vault');
  assert.deepEqual(select.children.map(o => o.textContent), ['Choose a vault', 'Notes'], 'only the owner’s vaults');
  select.value = '1';
  select.value = '0';
  select.listeners.change[0]();
  assert.match(page.getElementById('migrate-grant-target').textContent, /Target vault: Notes/);
  const allow = page.getElementById('migrate-grant-allow');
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
});

test('the grant module writes no records, logs nothing and has no HTML sinks', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = (await readFile(new URL('./vault-migrate-grant.mjs', import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|console\.|localStorage|sessionStorage|caches\.|serviceWorker|sendBeacon|xrpc|createSpace|createRecord|putRecord|deleteRecord|applyWrites|fetchHandler/);
});
