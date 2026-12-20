import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createHostedCrateRouter } from './hosted-router.mjs';
import { createOAuthStorage, openOAuthStorage, remoteBackend } from './oauth-storage.mjs';
import { indexSettings, remoteIndex } from './crate-index.mjs';
import { appSecurityHeaders } from './csp.mjs';
import { readContainerRevision } from './revision.mjs';
import { vaultClientMetadataPath, vaultHost } from './vault-oauth.mjs';

// Cloudflare Containers pass configuration and secrets as environment values and
// reach the OAuth vault Durable Object through a Worker outbound intercept.
const remote = process.env.CRATE_OAUTH_VAULT_URL;
let config, storage, keys;
if (remote) {
  config = JSON.parse(process.env.CRATE_HOSTED_CONFIG_JSON ?? '{}');
  if (!config.entries?.length) throw new Error('Configure pilot Spaces in CRATE_HOSTED_CONFIG_JSON');
  storage = createOAuthStorage(remoteBackend(remote), Buffer.from(process.env.CRATE_OAUTH_STORAGE_KEY ?? '', 'base64'));
  keys = JSON.parse(process.env.CRATE_OAUTH_SIGNING_KEYS ?? '[]');
} else {
  const configPath = process.env.CRATE_HOSTED_CONFIG;
  if (!configPath || !isAbsolute(configPath)) throw new Error('Set CRATE_HOSTED_CONFIG to a private absolute path');
  config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!config.entries?.length || !isAbsolute(config.database ?? '') || !isAbsolute(config.storageKeyFile ?? '') ||
      !isAbsolute(config.signingKeysFile ?? '')) {
    throw new Error('Configure pilot Spaces, a persistent database, and separate key files');
  }
  storage = openOAuthStorage(config.database, await readFile(config.storageKeyFile));
  keys = JSON.parse(await readFile(config.signingKeysFile, 'utf8'));
}
const origin = new URL(config.origin);
// Off unless CRATE_INDEX_ENABLED is "true" with a valid key (fails closed).
const indexing = indexSettings();
const index = indexing.enabled ? { key: indexing.key, call: remoteIndex(indexing.url) } : undefined;
const routes = await createHostedCrateRouter({ ...config, storage, keys, index });
const workspace = fileURLToPath(new URL('../../web/crate-local/', import.meta.url));
const marketing = fileURLToPath(new URL('../../public/', import.meta.url));
const renderer = fileURLToPath(new URL('../crate-local/node_modules/markdown-it/dist/browser/', import.meta.url));
const markdownIt = await readFile(resolve(renderer, 'markdown-it.esm.min.mjs'));

// Static assets carry the deploy's content hash, so browsers keep them for a
// year and a new deploy is a new URL. The page itself is never cached.
const assets = new Map();
for (const name of ['crate.js', 'crate.css', 'theme-init.js', 'handle-typeahead.js', 'crate-cache.js', 'reader-store.js', 'doc-links.js', 'place.js', 'markdown-rules.js', 'fonts/inter.woff2', 'fonts/space-grotesk.woff2']) {
  assets.set(name, await readFile(resolve(workspace, name)));
}
// Versioned URLs need the /app/* Worker route. The exact /assets route
// misses requests with a query string and falls through to the landing site.
assets.set('markdown-it.js', markdownIt);
const digest = createHash('sha256');
for (const [name, bytes] of assets) digest.update(name).update(bytes);
for (const name of await readdir(workspace)) if (!assets.has(name) && name !== 'fonts') digest.update(name);
const revision = digest.digest('hex').slice(0, 12);
const v = '?v=' + revision;
assets.set('crate.js', assets.get('crate.js').toString()
  .replace("from '/assets/markdown-it.js'", "from '/app/markdown-it.js" + v + "'")
  .replace("from '/app/handle-typeahead.js'", "from '/app/handle-typeahead.js" + v + "'")
  .replace("from '/app/crate-cache.js'", "from '/app/crate-cache.js" + v + "'")
  .replace("from '/app/reader-store.js'", "from '/app/reader-store.js" + v + "'")
  .replace("from '/app/doc-links.js'", "from '/app/doc-links.js" + v + "'")
  .replace("from '/app/place.js'", "from '/app/place.js" + v + "'")
  .replace("from '/app/markdown-rules.js'", "from '/app/markdown-rules.js" + v + "'"));
assets.set('crate.css', assets.get('crate.css').toString().replace(/url\((fonts\/[a-z-]+\.woff2)\)/g, 'url($1' + v + ')'));
const document = (await readFile(resolve(workspace, 'index.html'), 'utf8'))
  .replace('<body>', '<body data-auth-mode="atproto">')
  .replace('<script src="/app/theme-init.js"></script>', '<script src="/app/theme-init.js' + v + '"></script>')
  .replace('href="/app/crate.css"', 'href="/app/crate.css' + v + '"')
  .replace('<script type="module" src="/app/crate.js"></script>',
    '<link rel="modulepreload" href="/app/markdown-it.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/handle-typeahead.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/crate-cache.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/reader-store.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/doc-links.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/place.js' + v + '">\n  ' +
    '<link rel="modulepreload" href="/app/markdown-rules.js' + v + '">\n  ' +
    '<link rel="preload" href="/app/fonts/inter.woff2' + v + '" as="font" type="font/woff2" crossorigin>\n  ' +
    '<script type="module" src="/app/crate.js' + v + '"></script>');
const types = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
const cacheFor = req => req.query.v === revision ? 'public, max-age=31536000, immutable' : 'no-cache';

const app = express();
app.disable('x-powered-by');
app.enable('strict routing');
const containerRevision = await readContainerRevision();
app.use((_req, res, next) => {
  res.set('X-Crate-Container-Revision', containerRevision);
  next();
});
// A separate vault origin (CRATE_VAULT_ORIGIN, flag on) may reach only its client metadata.
const isVaultMetadata = req => req.path === vaultClientMetadataPath && req.method === 'GET' &&
  vaultHost(origin.origin) !== undefined && req.headers.host === vaultHost(origin.origin);
app.use((req, res, next) => req.headers.host === origin.host || isVaultMetadata(req) ? next() : res.sendStatus(421));
app.use(routes);
const securityHeaders = appSecurityHeaders(origin.origin);
app.use('/app', (_req, res, next) => {
  res.set(securityHeaders);
  next();
});
app.get('/app', (_req, res) => res.redirect(308, '/app/'));
app.get('/app/', (_req, res) => res.set('Cache-Control', 'private, no-store').type('html').send(document));
app.get('/app/*name', (req, res, next) => {
  const name = req.params.name.join('/');
  if (!assets.has(name)) return next();
  res.set('Cache-Control', cacheFor(req)).type(types[name.split('.').pop()]).send(assets.get(name));
});
app.use('/app', express.static(workspace, { index: false }));
app.get('/assets/markdown-it.js', (req, res) =>
  res.set('Cache-Control', cacheFor(req)).type('text/javascript').send(markdownIt));
app.get(['/library', '/library.html'], (_req, res) => res.redirect(302, '/app/'));
app.use(express.static(marketing));
app.use((error, _req, res, _next) => {
  console.error('Request failed:', error?.name, error?.message);
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request is too large for Crate (the limit is ' + error.limit + ' bytes). Nothing was saved.', code: 'request_too_large' });
  }
  const code = typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
  return res.status(503).json({ error: 'Crate is temporarily unavailable (' + code + ').', code });
});

const port = Number(process.env.PORT ?? 3000);
const host = process.env.CRATE_LISTEN_HOST ?? '127.0.0.1';
const server = app.listen(port, host, () => console.log('Crate hosted pilot listening on ' + host + ':' + port));
// The workspace Durable Object sends SIGTERM before replacing this container
// (deploy/workspace/container-lifecycle.mjs). Node as PID 1 ignores SIGTERM
// without a handler, so close gracefully: stop accepting, finish in-flight.
process.once('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // Exit on our own just before the lifecycle's 10 s destroy() fallback
  // (STOP_GRACE_MS), after the DO has already drained for up to 10 s.
  setTimeout(() => process.exit(0), 8000).unref();
});
