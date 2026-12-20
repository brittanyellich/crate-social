import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { buildOAuthClientBrowser, bundlePath } from './build-oauth-client-browser.mjs';

// Bump together with the pinned version: rebuild, then update this hash.
const bundleSha256 = 'd8cd548d4032016a19f6f7487c5079922eccbe8088cdb2bc1afcb272da2d89fd';
const bundle = await readFile(bundlePath);

test('the dependency is pinned exactly and recorded in the lockfile', async () => {
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.devDependencies['@atproto/oauth-client-browser'], '0.6.1');
  assert.equal(pkg.dependencies['@atproto/oauth-client-browser'], undefined, 'bundled, not a runtime dependency');
  const lock = JSON.parse(await readFile(new URL('./package-lock.json', import.meta.url), 'utf8'));
  const entry = lock.packages['node_modules/@atproto/oauth-client-browser'];
  assert.equal(entry.version, '0.6.1');
  assert.equal(entry.integrity, 'sha512-NvDYp1boMvRkoQBWyC6czfvOghfqkPYC31swlEucaVrbT/uKtpL3T567cebAMyUlquwk/wrMDNpwU5fbw5+20g==');
});

test('the committed bundle has the pinned hash and rebuilds byte-for-byte', async () => {
  assert.equal(createHash('sha256').update(bundle).digest('hex'), bundleSha256);
  assert.ok((await buildOAuthClientBrowser()).equals(bundle), 'run node scripts/crate-hosted/build-oauth-client-browser.mjs');
});

test('the bundle has no eval, Function constructor, remote imports, source maps or local paths', () => {
  const text = bundle.toString('utf8');
  assert.doesNotMatch(text, /\beval\b/);
  assert.doesNotMatch(text, /\bFunction\s*\(/);
  assert.doesNotMatch(text, /sourceMappingURL|sourceURL/);
  assert.doesNotMatch(text, /node_modules|\/Users\/|\/private\/|\/home\/|[A-Z]:\\\\/);
  assert.doesNotMatch(text, /\bimport\s*\(|\bfrom\s*["']|^import\s/m, 'self-contained: no imports of any kind');
  assert.doesNotMatch(text, /unpkg|jsdelivr|esm\.sh|skypack|cdnjs/);
});

// The bundle leaves timers open once imported, so it runs in a child process.
// It uses Node's own globalThis.crypto.subtle, as a browser would.
test('exports are present and DPoP keys it generates are non-extractable', () => {
  const script = `
    const m = await import(${JSON.stringify(bundlePath.href)});
    const key = await m.WebcryptoKey.generate(['ES256']);
    console.log(JSON.stringify({
      types: ['BrowserOAuthClient', 'OAuthClient', 'WebcryptoKey', 'buildLoopbackClientId'].map(k => typeof m[k]),
      priv: key.cryptoKeyPair.privateKey.extractable,
      pub: key.cryptoKeyPair.publicKey.extractable,
      exported: await crypto.subtle.exportKey('jwk', key.cryptoKeyPair.privateKey).then(() => true, () => false),
    }));
    process.exit(0);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.deepEqual(out.types, ['function', 'function', 'function', 'function']);
  assert.equal(out.priv, false, 'privateKey.extractable');
  assert.equal(out.pub, true);
  assert.equal(out.exported, false, 'the private key cannot be exported');
});

test('nothing in the main browser app loads the bundle', async () => {
  const web = new URL('../../web/crate-local/', import.meta.url);
  for (const name of await readdir(web, { recursive: true })) {
    if (!/\.(m?js|html|css)$/.test(name)) continue;
    const source = await readFile(new URL(name, web), 'utf8');
    assert.doesNotMatch(source, /vault-oauth-client/, name);
    // reader-store.js names the library's storage keys so it can clear them.
    if (name !== 'reader-store.js') assert.doesNotMatch(source, /oauth-client-browser/, name);
  }
});
