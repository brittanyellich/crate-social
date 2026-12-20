import { Router } from 'express';
import { vaultReaderFlagOn } from './vault-reader-flag.mjs';
import { isMigrateSkey, migrateCallbackPath, migrateMetadataPath, migrateScope } from './vault-migrate-grant.mjs';

// The browser vault reader is a separate, public OAuth client that can only
// read FieldNotes vaults the signed-in account is the authority of. Widening
// this scope is a security change: keep it in this one constant.
export const vaultReaderScope = 'atproto space:ink.fieldnotes.vault?authority=self&action=read';
export const vaultClientMetadataPath = '/oauth/vault-client-metadata.json';
export const vaultCallbackPath = '/oauth/vault-callback';

// CRATE_VAULT_ORIGIN puts the reader on its own origin (for example
// https://vault.example); unset, it shares the app origin. Same rules as the
// app's own client metadata: HTTPS, no port, no path.
export function vaultOrigin(appOrigin, env = process.env) {
  const origin = env.CRATE_VAULT_ORIGIN || appOrigin;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin || url.port) {
    throw new Error('The vault reader requires an HTTPS origin without a port');
  }
  return origin;
}

export function vaultClientMetadata(origin) {
  return {
    client_id: origin + vaultClientMetadataPath,
    client_name: 'Crate vault reader',
    client_uri: origin,
    redirect_uris: [origin + vaultCallbackPath],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: vaultReaderScope,
    token_endpoint_auth_method: 'none',
    dpop_bound_access_tokens: true,
  };
}

// The migration's write grant (vault-migrate-grant.mjs): its own public
// client per target vault, never the reader's. Its only scope creates pages
// and blocks in that one vault.
export function vaultMigrateClientMetadata(origin, skey) {
  return {
    client_id: origin + migrateMetadataPath(skey),
    client_name: 'Crate copy to FieldNotes',
    client_uri: origin,
    redirect_uris: [origin + migrateCallbackPath(skey)],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: migrateScope(skey),
    token_endpoint_auth_method: 'none',
    dpop_bound_access_tokens: true,
  };
}
export const vaultMigrateMetadataRoute = /^\/oauth\/vault-migrate\/([^/]+)\/client-metadata\.json$/;

// The authorization server fetches this document without a session, so only
// the flag gates it; the owner allowlist applies where vault data is read.
// It answers only on the configured vault origin's host, and is 404 when the
// flag is off or the configured origin is invalid.
export function vaultHost(appOrigin, env = process.env) {
  if (!vaultReaderFlagOn(env)) return undefined;
  try {
    return new URL(vaultOrigin(appOrigin, env)).host;
  } catch {
    return undefined;
  }
}

export function vaultClientMetadataRoutes({ appOrigin, env = process.env }) {
  const router = Router({ caseSensitive: true, strict: true });
  router.get(vaultClientMetadataPath, (req, res) => {
    const host = vaultHost(appOrigin, env);
    if (!host || req.headers.host !== host) return res.status(404).set('Cache-Control', 'no-store').end();
    res.set('Cache-Control', 'public, max-age=300').json(vaultClientMetadata(vaultOrigin(appOrigin, env)));
  });
  // Same gating; the skey must be valid and already in canonical form.
  router.get(vaultMigrateMetadataRoute, (req, res) => {
    const host = vaultHost(appOrigin, env);
    const skey = vaultMigrateMetadataRoute.exec(req.path)?.[1];
    if (!host || req.headers.host !== host || !isMigrateSkey(skey) || req.originalUrl !== migrateMetadataPath(skey)) {
      return res.status(404).set('Cache-Control', 'no-store').end();
    }
    res.set('Cache-Control', 'public, max-age=300').json(vaultMigrateClientMetadata(vaultOrigin(appOrigin, env), skey));
  });
  return router;
}
