import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import { appCspDirectives, appSecurityHeaders } from './csp.mjs';
import { vaultCallbackPath } from './vault-oauth.mjs';
import { vaultPageHtml } from './vault-page.mjs';
import { requireVaultReader } from './vault-reader-flag.mjs';
import { migrationConfig } from './migration-config.mjs';
import { readContainerRevision } from './revision.mjs';
import { isMigrateSkey, migrateCallbackPattern } from './vault-migrate-grant.mjs';

export const vaultReassemblePath = '/app/vault-reassemble.js';
export const vaultOAuthClientPath = '/app/vault-oauth-client.js';
export const vaultPagePath = '/app/vault';
export const vaultAppPath = '/app/vault-app.js';
export const vaultFetchPath = '/app/vault-fetch.js';
export const vaultRenderPath = '/app/vault-render.js';
// The FieldNotes migration preview (M1): the converter, the counting and the
// page script, plus the private author and exclusion lists. Read-only; no
// route here accepts document content.
export const vaultConverterPath = '/app/vault-fieldnotes.js';
export const vaultMigrateCountPath = '/app/vault-migrate-count.js';
export const vaultMigratePreviewPath = '/app/vault-migrate-preview.js';
export const vaultMigrationConfigPath = '/app/vault-migration-config';
// The migration's write grant (M2): its client code. Its callback is the
// reader page again, at /oauth/vault-migrate/<skey>/callback.
export const vaultMigrateGrantPath = '/app/vault-migrate-grant.js';
export const vaultMigrateRunPath = '/app/vault-migrate-run.js';
// The same policy as the rest of /app: one Trusted Types policy,
// crate-markdown (here, the vault renderer's), and no default policy.
export const vaultCspDirectives = appCspDirectives;

// Serves the render-only reassembler's own bytes (never imported here) to
// viewers the vault reader is enabled for; everyone else gets a 404. Any other
// /app/vault-* path is refused outright, so no static handler can serve one.
export async function vaultReaderRoutes({ viewerOf, origin, env = process.env, revision }) {
  const converterRevision = revision ?? await readContainerRevision();
  const source = await readFile(new URL('./vault-reassemble.mjs', import.meta.url));
  const oauthClient = await readFile(new URL('./vendor/oauth-client-browser.js', import.meta.url));
  const securityHeaders = appSecurityHeaders(origin);
  const router = Router({ caseSensitive: true, strict: true });
  router.get(vaultReassemblePath, requireVaultReader(viewerOf, env), (_req, res) => {
    res.status(200).set({
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': String(source.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(source);
  });
  // The vendored @atproto/oauth-client-browser bundle (build-oauth-client-browser.mjs).
  router.get(vaultOAuthClientPath, requireVaultReader(viewerOf, env), (_req, res) => {
    res.status(200).set(securityHeaders).set({
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': String(oauthClient.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(oauthClient);
  });
  // The reader page, its script and the OAuth callback (the same page) carry
  // the enforcing /app CSP, which their markup and script are written for.
  const appJs = await readFile(new URL('./vault-app.mjs', import.meta.url));
  const fetchJs = await readFile(new URL('./vault-fetch.mjs', import.meta.url));
  const renderJs = await readFile(new URL('./vault-render.mjs', import.meta.url));
  const page = Buffer.from(vaultPageHtml);
  const enforcing = { 'Content-Security-Policy': vaultCspDirectives.join('; '), 'Referrer-Policy': 'no-referrer' };
  const send = (bytes, type) => (_req, res) => {
    res.status(200).set(enforcing).set({
      'Content-Type': type,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(bytes);
  };
  router.get([vaultPagePath, vaultCallbackPath], requireVaultReader(viewerOf, env), send(page, 'text/html; charset=utf-8'));
  router.get(vaultAppPath, requireVaultReader(viewerOf, env), send(appJs, 'text/javascript; charset=utf-8'));
  router.get(vaultFetchPath, requireVaultReader(viewerOf, env), send(fetchJs, 'text/javascript; charset=utf-8'));
  router.get(vaultRenderPath, requireVaultReader(viewerOf, env), send(renderJs, 'text/javascript; charset=utf-8'));
  const converterJs = await readFile(new URL('../crate-local/fieldnotes-core.mjs', import.meta.url));
  const countJs = await readFile(new URL('./vault-migrate-count.mjs', import.meta.url));
  const previewJs = await readFile(new URL('./vault-migrate-preview.mjs', import.meta.url));
  router.get(vaultConverterPath, requireVaultReader(viewerOf, env), send(converterJs, 'text/javascript; charset=utf-8'));
  router.get(vaultMigrateCountPath, requireVaultReader(viewerOf, env), send(countJs, 'text/javascript; charset=utf-8'));
  router.get(vaultMigratePreviewPath, requireVaultReader(viewerOf, env), send(previewJs, 'text/javascript; charset=utf-8'));
  const grantJs = await readFile(new URL('./vault-migrate-grant.mjs', import.meta.url));
  router.get(vaultMigrateGrantPath, requireVaultReader(viewerOf, env), send(grantJs, 'text/javascript; charset=utf-8'));
  const runJs = await readFile(new URL('./vault-migrate-run.mjs', import.meta.url));
  router.get(vaultMigrateRunPath, requireVaultReader(viewerOf, env), send(runJs, 'text/javascript; charset=utf-8'));
  const migrateCallback = (req, _res, next) => isMigrateSkey(migrateCallbackPattern.exec(req.path)?.[1]) ? next() : next('route');
  router.get(migrateCallbackPattern, migrateCallback, requireVaultReader(viewerOf, env), send(page, 'text/html; charset=utf-8'));
  router.all(migrateCallbackPattern, (_req, res) => res.status(404).end());
  // Only to a viewer the vault reader is enabled for (an allowlisted owner).
  router.get(vaultMigrationConfigPath, requireVaultReader(viewerOf, env), (_req, res) => {
    const body = Buffer.from(JSON.stringify(migrationConfig(env, converterRevision)));
    res.status(200).set(enforcing).set({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(body);
  });
  router.all(vaultCallbackPath, (_req, res) => res.status(404).end());
  router.use((req, res, next) => isVaultPath(req.path) ? res.sendStatus(404) : next());
  return router;
}

export function isVaultPath(path) {
  let decoded = path;
  try {
    for (let i = 0; i < 3 && decoded !== decodeURIComponent(decoded); i++) decoded = decodeURIComponent(decoded);
  } catch {
    return /^\/app\//i.test(path);
  }
  const lower = decoded.toLowerCase().replaceAll('\\', '/');
  return lower.startsWith('/app/') && lower.split('/').some(part => part === 'vault' || part.startsWith('vault-'));
}
