import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { sessionRoute } from './session-route.mjs';
import { appCspDirectives, appSecurityHeaders } from './csp.mjs';
import { vaultCallbackPath } from './vault-oauth.mjs';
import { vaultConsentText } from './vault-page.mjs';
import { isVaultPath, vaultAppPath, vaultFetchPath, vaultRenderPath, vaultOAuthClientPath, vaultPagePath, vaultReaderRoutes, vaultReassemblePath } from './vault-routes.mjs';

const expectedPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.bsky.app; font-src 'self'; manifest-src 'self'; connect-src 'self' https:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https:; require-trusted-types-for 'script'; trusted-types crate-markdown";

// Synthetic identifiers only.
const owner = 'did:plc:' + 'a'.repeat(24);
const stranger = 'did:plc:' + 'b'.repeat(24);
const on = { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owner };
const source = await readFile(new URL('./vault-reassemble.mjs', import.meta.url));
const bundle = await readFile(new URL('./vendor/oauth-client-browser.js', import.meta.url));
const appOrigin = 'https://crate.example';

// Test-only seam: the fake session comes from a header this test server trusts.
// Production passes the OAuth session lookup instead.
const fakeViewer = async req => {
  const did = req.headers['x-test-viewer'];
  return did ? { did, handle: 'someone.test' } : undefined;
};

async function serve(env, { staticDir } = {}) {
  const app = express();
  app.use(await vaultReaderRoutes({ viewerOf: fakeViewer, origin: appOrigin, env }));
  app.get('/api/session', sessionRoute({
    viewerOf: fakeViewer, profileOf: async () => ({ displayName: 'Someone' }), agentOf: async () => ({}),
    canCreateCommunity: false, indexedSearch: false, env,
  }));
  if (staticDir) app.use('/app', express.static(staticDir, { index: false }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const request = (path, { method = 'GET', viewer, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...headers, ...(viewer && { 'x-test-viewer': viewer }) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  return { request, close: () => new Promise(resolve => server.close(resolve)) };
}

test('/api/session reports features.vaultReader only for an allowlisted session with the flag on', async () => {
  for (const [env, viewer, expected] of [
    [{}, owner, false],
    [{ CRATE_VAULT_READER_OWNERS: owner }, owner, false],
    [on, stranger, false],
    [on, owner, true],
    [{ ...on, CRATE_VAULT_READER: 'yes' }, owner, false],
    [{ ...on, CRATE_VAULT_READER_OWNERS: stranger + ',' + owner }, owner, true],
    [{ ...on, CRATE_VAULT_READER_OWNERS: owner + ',' + stranger }, stranger, true],
  ]) {
    const { request, close } = await serve(env);
    try {
      const res = await request('/api/session', { viewer });
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.deepEqual(body, { did: viewer, handle: 'someone.test', displayName: 'Someone', canCreateCommunity: false, features: { vaultReader: expected } });
      // Only the viewer's own boolean: no other owner, and nothing of the list.
      for (const did of [owner, stranger].filter(did => did !== viewer)) assert.ok(!res.body.includes(did), 'session names another owner');
      assert.doesNotMatch(String(res.body), /OWNERS|owners/);
      assert.equal((await request('/api/session')).status, 401);
    } finally {
      await close();
    }
  }
});

const variants = [
  '/app/vault-reassemble.js/', '/app/VAULT-REASSEMBLE.JS', '/App/vault-reassemble.js', '/app/Vault-reassemble.js',
  '/app/vault-reassemble%2ejs', '/app/%76ault-reassemble.js', '/app/vault-reassemble.js%00', '/app//vault-reassemble.js',
  '/app/./vault-reassemble.js', '/app/x/../vault-reassemble.js', '/app/vault-reassemble.mjs', '/app/vault-other.js',
  '/app/fonts/vault-x.js', '/app/%2576ault-reassemble.js', '/app/vault-reassemble.js;x',
  '/app/vault-oauth-client.js/', '/app/VAULT-OAUTH-CLIENT.JS', '/App/vault-oauth-client.js', '/app/vault-oauth-client%2ejs',
  '/app/%76ault-oauth-client.js', '/app//vault-oauth-client.js', '/app/x/../vault-oauth-client.js', '/app/vault-oauth-client.mjs',
  '/app/vault-oauth-client.js%00', '/app/%2576ault-oauth-client.js', '/app/vault-oauth-client.js;x', '/app/vendor/oauth-client-browser.js',
  '/vendor/oauth-client-browser.js', '/app/oauth-client-browser.js',
];

test('the reassembler is 404 with the flag off, for strangers and when signed out, whatever the method or path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-vault-static-'));
  await writeFile(join(dir, 'vault-reassemble.js'), 'leak');
  await writeFile(join(dir, 'vault-other.js'), 'leak');
  await writeFile(join(dir, 'vault-oauth-client.js'), 'leak');
  await writeFile(join(dir, 'vault'), 'leak');
  await writeFile(join(dir, 'vault-app.js'), 'leak');
  await writeFile(join(dir, 'vault-fetch.js'), 'leak');
  await writeFile(join(dir, 'vault-render.js'), 'leak');
  await writeFile(join(dir, 'ok.js'), 'fine');
  try {
    for (const [env, viewer] of [[{}, owner], [{ CRATE_VAULT_READER_OWNERS: owner }, owner], [on, stranger], [on, undefined]]) {
      const { request, close } = await serve(env, { staticDir: dir });
      try {
        for (const path of [vaultReassemblePath, vaultOAuthClientPath, vaultPagePath, vaultAppPath, vaultFetchPath, vaultRenderPath, vaultCallbackPath, vaultCallbackPath + '?code=x&state=y&iss=z', vaultPagePath + '/']) for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
          const res = await request(path, { method, viewer, headers: { 'If-None-Match': '*', 'If-Modified-Since': new Date().toUTCString() } });
          assert.equal(res.status, 404, `${path} ${method} ${JSON.stringify(env)} ${viewer}`);
          assert.ok(!res.body.includes('leak') && !res.body.includes(source.subarray(0, 40)) && !res.body.includes(bundle.subarray(0, 40)));
        }
        for (const path of variants) {
          const res = await request(path, { viewer });
          assert.ok(res.status === 404 || res.status === 400, `${path} gave ${res.status}`);
          assert.ok(!res.body.includes('leak'), path);
        }
        assert.equal((await request('/app/ok.js')).status, 200, 'static still serves other files');
      } finally {
        await close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an allowlisted owner gets the exact module bytes, private and uncached', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-vault-static-'));
  await writeFile(join(dir, 'vault-other.js'), 'leak');
  const { request, close } = await serve(on, { staticDir: dir });
  try {
    const res = await request(vaultReassemblePath, { viewer: owner });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers.etag, undefined);
    assert.ok(res.body.equals(source), 'served bytes are the module on disk');
    const conditional = await request(vaultReassemblePath, { viewer: owner, headers: { 'If-None-Match': '*' } });
    assert.equal(conditional.status, 200);
    const head = await request(vaultReassemblePath, { method: 'HEAD', viewer: owner });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-length'], String(source.length));
    for (const path of variants) {
      const other = await request(path, { viewer: owner });
      assert.ok(other.status === 404 || other.status === 400, `${path} gave ${other.status}`);
      assert.ok(!other.body.includes('leak'), path);
    }
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an allowlisted owner gets the exact OAuth client bundle, private, uncached and under the /app CSP', async () => {
  const { request, close } = await serve(on);
  try {
    const res = await request(vaultOAuthClientPath, { viewer: owner });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers.etag, undefined);
    for (const [name, value] of Object.entries(appSecurityHeaders(appOrigin))) assert.equal(res.headers[name.toLowerCase()], value, name);
    assert.ok(res.body.equals(bundle), 'served bytes are the vendored bundle');
    assert.equal((await request(vaultOAuthClientPath, { viewer: owner, headers: { 'If-None-Match': '*' } })).status, 200);
    const head = await request(vaultOAuthClientPath, { method: 'HEAD', viewer: owner });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-length'], String(bundle.length));
  } finally {
    await close();
  }
});

test('isVaultPath catches encoded, cased and nested vault-* paths under /app only', () => {
  for (const path of ['/app/vault-x.js', '/APP/Vault-x', '/app/%76ault-x', '/app/%2576ault-x', '/app/a/vault-x', '/app/a\\vault-x', '/app/%E0%A4%A'])
    assert.equal(isVaultPath(path), true, path);
  for (const path of ['/app/', '/app/crate.js', '/vault-x.js', '/api/session', '/app/myvault-x'])
    assert.equal(isVaultPath(path), false, path);
});

test('no browser app module imports the reassembler', async () => {
  const dir = new URL('../../web/crate-local/', import.meta.url);
  for (const name of await readdir(dir, { recursive: true })) {
    if (!/\.(m?js|html)$/.test(name)) continue;
    assert.doesNotMatch(await readFile(new URL(name, dir), 'utf8'), /vault-reassemble/, name);
  }
});

test('an allowlisted owner gets the vault page, its script and the callback under the exact enforcing CSP', async () => {
  const { request, close } = await serve(on);
  try {
    for (const [path, type] of [[vaultPagePath, 'text/html'], [vaultCallbackPath + '?code=x&state=y&iss=z', 'text/html'], [vaultAppPath, 'text/javascript'], [vaultFetchPath, 'text/javascript'], [vaultRenderPath, 'text/javascript']]) {
      const res = await request(path, { viewer: owner });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers['content-type'], type + '; charset=utf-8', path);
      // Hugo's snapshot: the exact enforcing header on the vault routes.
      assert.equal(res.headers['content-security-policy'], expectedPolicy, path);
      assert.equal(res.headers['content-security-policy'], appCspDirectives.join('; '), path);
      assert.match(res.headers['content-security-policy'], /script-src 'self'(;|$)/, path);
      assert.doesNotMatch(res.headers['content-security-policy'], /unsafe-inline|unsafe-eval/, path);
      assert.equal(res.headers['cache-control'], 'private, no-store', path);
      assert.equal(res.headers['referrer-policy'], 'no-referrer', path);
      const body = res.body.toString();
      if (type === 'text/html') {
        assert.doesNotMatch(body, /<script(?![^>]*\bsrc=)|<style|\sstyle=|\son[a-z]+=/i, 'no inline script or style');
        assert.doesNotMatch(body, /did:/, 'no DID in the page');
        for (const line of vaultConsentText) assert.ok(body.includes(line.replace(/&/g, '&amp;')), line);
      }
    }
    assert.equal((await request(vaultCallbackPath, { method: 'POST', viewer: owner })).status, 404);
  } finally {
    await close();
  }
});
