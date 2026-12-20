import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import express from 'express';
import { vaultOAuthClientPath } from './vault-routes.mjs';
import { vaultOriginAllows, vaultOriginPaths, vaultClientMetadata, vaultClientMetadataRoutes, vaultHost, vaultOrigin, vaultReaderScope } from './vault-oauth.mjs';

const app = 'https://crate.example';
const on = { CRATE_VAULT_READER: '1' };

test('the vault reader scope is exactly one read-only, self-authority space grant', () => {
  assert.equal(vaultReaderScope, 'atproto space:ink.fieldnotes.vault?authority=self&action=read');
  const parts = vaultReaderScope.split(' ');
  assert.deepEqual(parts, ['atproto', 'space:ink.fieldnotes.vault?authority=self&action=read']);
  for (const part of parts) {
    assert.doesNotMatch(part, /^transition:|^include:|^repo:|^rpc:|^blob:|^account:|^identity:/);
    assert.doesNotMatch(part, /crate|\*|manage=|action=(?!read$)/);
  }
});

test('the scope string lives in one constant', async () => {
  const src = await readFile(new URL('./vault-oauth.mjs', import.meta.url), 'utf8');
  assert.equal(src.split('space:ink.fieldnotes.vault').length - 1, 1);
});

const expected = origin => JSON.stringify({
  client_id: origin + '/oauth/vault-client-metadata.json',
  client_name: 'Crate vault reader',
  client_uri: origin,
  redirect_uris: [origin + '/oauth/vault-callback'],
  application_type: 'web',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  scope: 'atproto space:ink.fieldnotes.vault?authority=self&action=read',
  token_endpoint_auth_method: 'none',
  dpop_bound_access_tokens: true,
});

test('the vault origin follows CRATE_VAULT_ORIGIN, else the app origin, HTTPS without port or path', () => {
  assert.equal(vaultOrigin(app, {}), app);
  assert.equal(vaultOrigin(app, { CRATE_VAULT_ORIGIN: '' }), app);
  assert.equal(vaultOrigin(app, { CRATE_VAULT_ORIGIN: 'https://vault.crate.example' }), 'https://vault.crate.example');
  for (const bad of ['http://vault.crate.example', 'https://vault.crate.example/', 'https://vault.crate.example:8443', 'https://vault.crate.example/x', 'not a url'])
    assert.throws(() => vaultOrigin(app, { CRATE_VAULT_ORIGIN: bad }), bad);
  assert.equal(vaultHost(app, {}), undefined, 'flag off');
  assert.equal(vaultHost(app, on), 'crate.example');
  assert.equal(vaultHost(app, { ...on, CRATE_VAULT_ORIGIN: 'https://vault.crate.example' }), 'vault.crate.example');
  assert.equal(vaultHost(app, { ...on, CRATE_VAULT_ORIGIN: 'http://vault.crate.example' }), undefined);
});

async function serve(env) {
  const server = express().use(vaultClientMetadataRoutes({ appOrigin: app, env })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const get = (path, host) => new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers: { Host: host } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
  return { get, close: () => new Promise(resolve => server.close(resolve)) };
}

test('exact metadata JSON on the app origin and on a separate vault origin', async () => {
  for (const [env, host, origin] of [[on, 'crate.example', app], [{ ...on, CRATE_VAULT_ORIGIN: 'https://vault.crate.example' }, 'vault.crate.example', 'https://vault.crate.example']]) {
    assert.equal(JSON.stringify(vaultClientMetadata(origin)), expected(origin));
    const { get, close } = await serve(env);
    try {
      const res = await get('/oauth/vault-client-metadata.json', host);
      assert.equal(res.status, 200);
      assert.equal(res.body, expected(origin));
      assert.match(res.headers['content-type'], /^application\/json/);
      assert.equal(res.headers['cache-control'], 'public, max-age=300');
      const other = host === 'crate.example' ? 'vault.crate.example' : 'crate.example';
      assert.equal((await get('/oauth/vault-client-metadata.json', other)).status, 404, 'only on the configured origin');
      assert.equal((await get('/oauth/Vault-client-metadata.json', host)).status, 404);
      assert.equal((await get('/oauth/vault-client-metadata.json/', host)).status, 404);
    } finally {
      await close();
    }
  }
});

test('404 when the flag is off or the vault origin is invalid, and no allowlist is needed', async () => {
  for (const env of [{}, { CRATE_VAULT_READER: 'yes' }, { CRATE_VAULT_ORIGIN: 'https://vault.crate.example' }, { ...on, CRATE_VAULT_ORIGIN: 'http://vault.crate.example' }]) {
    const { get, close } = await serve(env);
    try {
      for (const host of ['crate.example', 'vault.crate.example']) {
        const res = await get('/oauth/vault-client-metadata.json', host);
        assert.equal(res.status, 404, JSON.stringify(env) + ' ' + host);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.body, '');
      }
    } finally {
      await close();
    }
  }
});

test('no DID literals in the vault client module or its test', async () => {
  for (const name of ['./vault-oauth.mjs', './vault-oauth.test.mjs']) {
    assert.doesNotMatch(await readFile(new URL(name, import.meta.url), 'utf8'), new RegExp('did' + ':(plc|web):'));
  }
});

test('a separate vault host may GET only the exact vault paths, and only with the flag on', () => {
  assert.deepEqual(vaultOriginPaths, ['/oauth/vault-client-metadata.json', vaultOAuthClientPath]);
  const sep = { ...on, CRATE_VAULT_ORIGIN: 'https://vault.crate.example' };
  const req = (path, method = 'GET', host = 'vault.crate.example') => ({ path, method, headers: { host } });
  for (const path of vaultOriginPaths) {
    assert.equal(vaultOriginAllows(req(path), app, sep), true, path);
    assert.equal(vaultOriginAllows(req(path), app, { CRATE_VAULT_ORIGIN: sep.CRATE_VAULT_ORIGIN }), false, 'flag off');
    assert.equal(vaultOriginAllows(req(path), app, { ...sep, CRATE_VAULT_READER: 'yes' }), false);
    for (const method of ['HEAD', 'POST', 'PUT', 'OPTIONS', 'DELETE']) assert.equal(vaultOriginAllows(req(path, method), app, sep), false, method);
    for (const host of ['evil.example', 'crate.example', 'vault.crate.example:443', 'VAULT.crate.example', null])
      assert.equal(vaultOriginAllows(req(path, 'GET', host), app, sep), false, String(host));
    for (const variant of [path + '/', path.toUpperCase(), path.replace('vault', '%76ault'), path.replace('.js', '%2ejs'), '/' + path, path + ';x', path.replace(/\/([^/]+)$/, '/x/../$1')])
      assert.equal(vaultOriginAllows(req(variant), app, sep), false, variant);
  }
  for (const path of ['/', '/app/', '/app/vault-other.js', '/api/session', '/oauth/client-metadata.json', '/oauth/vault-callback', '/mcp'])
    assert.equal(vaultOriginAllows(req(path), app, sep), false, path);
});
