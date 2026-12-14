# Community Crate workspace on Cloudflare

`worker.mjs` routes only `/app`, `/app/*`, `/oauth/*`, `/api/*` and `/assets/markdown-it.js` on `crate.social` to a single Node Container (`CrateWorkspace`, `max_instances: 1`). The Riley landing Worker, the catalog's `/oauth-client-metadata.json`, `/account/` and `/library` routes, and PDS/Chat hosts are untouched.

OAuth state and sessions are AES-256-GCM encrypted inside the container and stored as ciphertext in the SQLite-backed `OAuthVault` Durable Object. The container reaches the vault only through an outbound intercept on `http://oauth-vault.internal` (`VaultBridge`); the vault has no public route. Callback state is deleted on read (`DELETE … RETURNING`), so it is consumed once. Refreshes are serialized in-process, which is sufficient with one container instance.

## Crate index (off by default)

`CrateIndex` is a SQLite Durable Object per crate (docs/design/crate-index.md), reached only from the container through an outbound intercept on `http://crate-index.internal` (`IndexBridge`). It stores AES-GCM sealed metadata and HMAC search tokens; the key (`CRATE_INDEX_KEY`) stays in the container. Nothing uses it unless `CRATE_INDEX_ENABLED` is `"true"` **and** `CRATE_INDEX_KEY` is set; otherwise the container gets exactly the pre-index environment.

## Secrets

`CRATE_OAUTH_STORAGE_KEY` (32 bytes, base64), `CRATE_OAUTH_SIGNING_KEYS` (JSON array of private P-256 JWKs), `CRATE_HOSTED_CONFIG_JSON` (origin, pilot `entries`, `groupHosts`). Set with `wrangler secret put`. Rotating the storage key invalidates all sessions.

## Local acceptance

Start Docker, generate `.dev.vars` with `ALLOW_TEST_HOOKS=true` and the three secrets, run `wrangler dev --local --port 19880`, then:

- `node deploy/workspace/container-replacement.test.mjs` — container ↔ intercept ↔ vault, stored session survives a forced container replacement, concurrent state reads return once.
- `CRATE_OAUTH_VAULT_URL=http://127.0.0.1:19880/__test/vault CRATE_REPLACE_CONTAINER_URL=http://127.0.0.1:19880/__test/replace-container node scripts/crate-hosted/browser-oauth.test.mjs` (plus `CRATE_PLAYWRIGHT_MODULE`, `CRATE_VLPDS_BIN`) — real ATProto sign-in against a disposable PDS with the Durable Object vault, replayed callback rejected, container replaced mid-session, refresh token rotated and concurrent refreshes serialized.

`ALLOW_TEST_HOOKS` must never be set in production.

## Rollback

Remove the five route bindings (or `wrangler rollback` to the previous version). Keep the `OAuthVault` namespace and storage key so existing sessions survive a redeploy.
