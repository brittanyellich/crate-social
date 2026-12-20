import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appCspDirectives } from './csp.mjs';
import { vaultReassemblePath } from './vault-routes.mjs';

test('configured hosted launcher preserves landing bytes and guards private routes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-host-check-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = 'https://crate.example';
  const storageKeyFile = join(dir, 'storage-key');
  const signingKeysFile = join(dir, 'oauth-keys.json');
  const config = join(dir, 'config.json');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await writeFile(storageKeyFile, randomBytes(32), { mode: 0o600 });
  await writeFile(signingKeysFile, JSON.stringify([{ ...privateKey.export({ format: 'jwk' }), kid: 'pilot' }]), { mode: 0o600 });
  await writeFile(config, JSON.stringify({
    origin, storageKeyFile, signingKeysFile, database: join(dir, 'sessions.sqlite'),
    entries: [{
      name: 'Private fixture', mode: 'invited', recipientDid: 'did:plc:invitee',
      space: 'at:space/did:plc:owner/social.crate.experimental.documents/notes',
    }],
    groupHosts: [],
  }), { mode: 0o600 });

  const child = spawn(process.execPath, ['scripts/crate-hosted/server.mjs'], {
    env: { ...process.env, PORT: String(port), CRATE_HOSTED_CONFIG: config },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    for await (const chunk of child.stdout) {
      if (chunk.toString().includes('listening')) break;
    }
    const request = (path, options = {}) => new Promise((resolve, reject) => {
      const incoming = httpRequest({
        hostname: '127.0.0.1', port, path, method: options.method,
        headers: { Host: 'crate.example', ...options.headers },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
          status: response.statusCode, headers: response.headers,
        })));
        response.on('error', reject);
      });
      incoming.on('error', reject);
      incoming.end();
    });
    const root = await request('/');
    assert.equal(root.status, 200);
    const revisionOf = response => response.headers.get('x-crate-container-revision');
    assert.equal(revisionOf(root), 'local');
    assert.equal(revisionOf(await request('/app/')), 'local');
    assert.equal(revisionOf(await request('/api/session')), 'local');
    assert.equal(revisionOf(await request('/app/', { headers: { Host: 'other.example' } })), 'local');
    assert.deepEqual(Buffer.from(await root.arrayBuffer()), await readFile('public/index.html'));
    assert.equal(root.headers.get('content-security-policy-report-only'), null);
    const workspace = await request('/app/');
    assert.equal(workspace.headers.get('cache-control'), 'private, no-store');
    // Hugo's snapshot: the exact enforcing header on /app/.
    assert.equal(workspace.headers.get('content-security-policy'), appCspDirectives.join('; '));
    assert.equal(workspace.headers.get('content-security-policy'), "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.bsky.app; font-src 'self'; manifest-src 'self'; connect-src 'self' https:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https:; require-trusted-types-for 'script'; trusted-types crate-markdown");
    assert.equal(workspace.headers.get('content-security-policy-report-only'), null);
    assert.equal((await request(vaultReassemblePath)).status, 404, 'flag off: the reassembler does not exist');
    assert.equal((await request('/app')).headers.get('content-security-policy'), appCspDirectives.join('; '));
    const page = await workspace.text();
    assert.match(page, /data-auth-mode="atproto"/);
    const revision = page.match(/\/app\/crate\.js\?v=([0-9a-f]{12})"/)[1];
    assert.match(page, new RegExp('/app/crate\\.css\\?v=' + revision));
    assert.match(page, new RegExp('modulepreload" href="/app/markdown-it\\.js\\?v=' + revision));
    const immutable = 'public, max-age=31536000, immutable';
    assert.match(page, new RegExp('<script src="/app/theme-init\\.js\\?v=' + revision + '"></script>'));
    const theme = await request('/app/theme-init.js?v=' + revision);
    assert.equal(theme.headers.get('cache-control'), immutable);
    assert.match(theme.headers.get('content-type'), /text\/javascript/);
    assert.equal(await theme.text(), await readFile('web/crate-local/theme-init.js', 'utf8'));
    const script = await request('/app/crate.js?v=' + revision);
    assert.equal(script.headers.get('cache-control'), immutable);
    assert.match(script.headers.get('content-type'), /text\/javascript/);
    const source = await script.text();
    assert.ok(source.includes("from '/app/markdown-it.js?v=" + revision + "'"));
    assert.ok(source.includes("from '/app/handle-typeahead.js?v=" + revision + "'"));
    assert.ok(source.includes("from '/app/crate-cache.js?v=" + revision + "'"));
    assert.ok(source.includes("from '/app/doc-links.js?v=" + revision + "'"));
    assert.match(page, new RegExp('modulepreload" href="/app/doc-links\\.js\\?v=' + revision));
    assert.equal((await request('/app/doc-links.js?v=' + revision)).status, 200);
    assert.match(page, new RegExp('modulepreload" href="/app/crate-cache\\.js\\?v=' + revision));
    assert.equal((await request('/app/crate-cache.js?v=' + revision)).headers.get('cache-control'), immutable);
    assert.ok(source.includes("from '/app/place.js?v=" + revision + "'"));
    assert.match(page, new RegExp('modulepreload" href="/app/place\\.js\\?v=' + revision));
    assert.ok(source.includes("from '/app/markdown-rules.js?v=" + revision + "'"));
    assert.match(page, new RegExp('modulepreload" href="/app/markdown-rules\\.js\\?v=' + revision));
    assert.equal((await request('/app/markdown-rules.js?v=' + revision)).headers.get('cache-control'), immutable);
    assert.equal((await request('/app/place.js?v=' + revision)).headers.get('cache-control'), immutable);
    const styles = await (await request('/app/crate.css?v=' + revision)).text();
    assert.ok(styles.includes('fonts/inter.woff2?v=' + revision));
    assert.equal((await request('/app/fonts/inter.woff2?v=' + revision)).headers.get('cache-control'), immutable);
    const renderer = await request('/app/markdown-it.js?v=' + revision);
    assert.equal(renderer.status, 200);
    assert.match(renderer.headers.get('content-type'), /javascript/);
    assert.equal(renderer.headers.get('cache-control'), immutable);
    assert.equal(await renderer.text(), await (await request('/assets/markdown-it.js')).text());
    const stale = await request('/app/crate.js?v=000000000000');
    assert.equal(stale.headers.get('cache-control'), 'no-cache');
    assert.ok(stale.headers.get('etag'));
    assert.equal((await request('/app/crate.js')).headers.get('cache-control'), 'no-cache');
    assert.equal((await request('/assets/markdown-it.js')).status, 200);
    const appMetadata = await request('/oauth/client-metadata.json');
    assert.equal(await appMetadata.clone().text(), "{\"client_id\":\"https://crate.example/oauth/client-metadata.json\",\"client_name\":\"Crate\",\"client_uri\":\"https://crate.example\",\"redirect_uris\":[\"https://crate.example/oauth/callback\",\"https://crate.example/oauth/owner-callback\",\"https://crate.example/oauth/mcp-callback\"],\"application_type\":\"web\",\"grant_types\":[\"authorization_code\",\"refresh_token\"],\"response_types\":[\"code\"],\"scope\":\"atproto space:social.crate.experimental.documents?authority=*&collection=social.crate.experimental.document&action=read&action=create&action=update&action=delete space:social.crate.experimental.documents?collection=social.crate.experimental.document&action=create&manage=create space:social.crate.experimental.documents?collection=social.crate.experimental.document&action=read&action=create&manage=create&manage=update\",\"token_endpoint_auth_method\":\"private_key_jwt\",\"token_endpoint_auth_signing_alg\":\"ES256\",\"dpop_bound_access_tokens\":true,\"jwks_uri\":\"https://crate.example/oauth/jwks.json\"}", 'the app client metadata is byte-for-byte unchanged');
    assert.equal((await request('/oauth/vault-client-metadata.json')).status, 404, 'flag off: no vault client');
    assert.equal((await request('/oauth/vault-client-metadata.json', { headers: { Host: 'vault.crate.example' } })).status, 421);
    assert.equal((await request('/app/vault-oauth-client.js')).status, 404, 'flag off: no OAuth client bundle');
    assert.equal((await request('/app/vault-oauth-client.js', { headers: { Host: 'vault.crate.example' } })).status, 421);
    const metadata = await appMetadata.json();
    assert.equal(metadata.client_id, origin + '/oauth/client-metadata.json');
    assert.equal(metadata.token_endpoint_auth_method, 'private_key_jwt');
    assert.deepEqual(metadata.redirect_uris, [origin + '/oauth/callback', origin + '/oauth/owner-callback', origin + '/oauth/mcp-callback']);
    const jwks = await (await request('/oauth/jwks.json')).json();
    assert.equal(jwks.keys[0].kid, 'pilot');
    assert.equal(jwks.keys[0].d, undefined);
    assert.equal((await request('/api/session')).status, 401);
    assert.equal((await request('/api/crates')).status, 401);
    const mcp = await request('/mcp', { method: 'POST' });
    assert.equal(mcp.status, 401);
    assert.match(mcp.headers.get('www-authenticate'), /resource_metadata=/);
    assert.equal((await (await request('/.well-known/oauth-protected-resource/mcp')).json()).resource, origin + '/mcp');
    assert.equal((await request('/oauth/login', { method: 'POST', headers: { Origin: 'https://other.example' } })).status, 403);
    assert.equal((await request('/app/', { headers: { Host: 'other.example' } })).status, 421);
  } finally {
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(dir, { recursive: true, force: true });
  }
});
