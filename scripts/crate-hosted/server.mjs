import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createHostedCrateRouter } from './hosted-router.mjs';
import { createOAuthStorage, openOAuthStorage, remoteBackend } from './oauth-storage.mjs';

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
const routes = await createHostedCrateRouter({ ...config, storage, keys });
const workspace = fileURLToPath(new URL('../../web/crate-local/', import.meta.url));
const marketing = fileURLToPath(new URL('../../public/', import.meta.url));
const document = (await readFile(resolve(workspace, 'index.html'), 'utf8'))
  .replace('<body>', '<body data-auth-mode="atproto">');
const renderer = fileURLToPath(new URL('../crate-local/node_modules/markdown-it/dist/browser/', import.meta.url));
await readFile(resolve(renderer, 'markdown-it.esm.min.mjs'));

const app = express();
app.disable('x-powered-by');
app.enable('strict routing');
app.use((req, res, next) => req.headers.host === origin.host ? next() : res.sendStatus(421));
app.use(routes);
app.get('/app', (_req, res) => res.redirect(308, '/app/'));
app.get('/app/', (_req, res) => res.set('Cache-Control', 'private, no-store').type('html').send(document));
app.use('/app', express.static(workspace, { index: false }));
app.get('/assets/markdown-it.js', (_req, res) =>
  res.type('text/javascript').sendFile('markdown-it.esm.min.mjs', { root: renderer }));
app.get(['/library', '/library.html'], (_req, res) => res.redirect(302, '/app/'));
app.use(express.static(marketing));
app.use((error, _req, res, _next) => (console.error('Request failed:', error?.name, error?.message), res.status(503)).json({ error: 'Crate is temporarily unavailable.' }));

const port = Number(process.env.PORT ?? 3000);
const host = process.env.CRATE_LISTEN_HOST ?? '127.0.0.1';
app.listen(port, host, () => console.log('Crate hosted pilot listening on ' + host + ':' + port));
