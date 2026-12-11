# Hosted Crate OAuth

The browser OAuth router uses the ATProto Node SDK for identity discovery, PAR, PKCE, DPoP, callback validation and rotating access. It publishes confidential client metadata and JWKS at the configured HTTPS origin. Mount it on the apex Express app with a bounded URL-encoded parser. The form posts the user’s ATProto handle or DID to `/oauth/login`; the callback is fixed and redirects to `/app/`. App routes call `viewer(req)` to obtain the verified DID and OAuth session. MCP authorization is independent.

Store the P-256 private signing keys and the separately generated 32-byte encryption key outside Git. Place SQLite in an owner-only persistent directory. The database stores encrypted SDK state, credentials and browser session mappings. The current lock coordinates renewals within one process. Choose a shared lock or a single service replica before staging. Outbound OAuth HTTP is restricted to public HTTPS hosts, with DNS checks performed at connection time. The network helper follows the agent-app-kit identity binding implementation.

## Reproduce local acceptance

Run with Node.js 22.13 or newer, Chrome, a Playwright installation, and a vlPDS binary that supports development and unregistered PLC mode.

```sh
npm ci --prefix scripts/crate-hosted
CRATE_VLPDS_BIN=/absolute/path/to/vlpds \
CRATE_PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
node scripts/crate-hosted/browser-oauth.test.mjs
```

The test starts its own disposable PDS and browser app on loopback. Set `CRATE_OAUTH_PDS_PORT` and `CRATE_OAUTH_APP_PORT` if its defaults are taken. It borrows agentapps.at's synthetic acceptance pattern: inject only its fixture DID and handle resolution, allow HTTP only in the test SDK client, and check the expected issuer and DID. It also checks a cookie-less callback, same-origin sign-out, browser and service restart, and a genuine OAuth refresh-token request to the fixture issuer. Hosted HTTPS metadata, confidential client assertions against a live provider, MCP grants and Space discovery have separate acceptance gates.

## Authorized Crate discovery

Mount `createHostedCrateRouter()` on the same apex server as the marketing assets. It composes browser OAuth with `GET /api/crates` and publishes only the read and Group Host service scopes needed for this pilot. Continue to use the fixture runner for the complete file tree and MCP. The hosted file-tree reader and MCP issuer still need to be wired to the production service.

Give the router a private, operator-approved list of compatible Crates. Each entry names an exact Space URI of type `social.crate.experimental.documents` and takes one of two admission paths:

- Group entries bind the Space authority to an exact group DID and an allowlisted Group Host service DID and HTTPS origin. Discovery queries that host for the signed-in actor using a method-bound service JWT from the actor's PDS.
- Named entries identify the exact recipient DID from an accepted invitation. Registration nominates a candidate. Invitation redemption and automatic enrollment are separate work.

Both paths request a new viewer-scoped Space credential before returning the Space name or URI. A failed Group Host check excludes its entries, and a failure to prove a Space's access excludes that Space. Results use `Cache-Control: private, no-store`. The credential exchange follows the Spaces beta SDK; the kit's older pinned PDS uses an earlier wire contract.

Run `node --test scripts/crate-hosted/discovery.test.mjs` for group pagination, named invite filtering, cross-identity denial, revocation, and the authenticated HTTP boundary. The Chrome OAuth test also calls the discovery route after restoring a real loopback OAuth session, with Space proof injected in that test. Staging still needs live Group Host, beta Space credential exchange and a separately authorized MCP connector.

## Run real kit-backed discovery acceptance

With a disposable agent-app-kit instance already running, set `AAK_KIT_ROOT` to the checkout and `CRATE_OAUTH_KIT_DESCRIPTOR` to its private descriptor. Set `CRATE_PLAYWRIGHT_MODULE` as above and run `node scripts/crate-hosted/browser-oauth.test.mjs`. The test creates a separate kit lease and uses the real kit PDS as the OAuth issuer. It exercises the same directory through Chrome and a separately authenticated MCP test client.

The test calls the actual Group Host actor-memberships endpoint and checks access through a fresh signed record read through the Space broker. It compares the stored payload, author DID, URI and CID. After group removal the group disappears from each directory even while the independent Crate Space grant remains. After named Space membership removal and credential revocation the directories are empty.

The test adapter uses the kit's PDS session token for its Group Host endpoint and preserves the exact alpha Space URI for broker requests. The production adapter instead requests a method-bound JWT and mints a fresh beta Space credential. Validate those two production calls against the selected staging Group Host and Space authority with disposable users before opening a hosted pilot. The MCP transport in this test is local and uses a separate disposable PDS session. It does not qualify hosted MCP OAuth.

## Run the read-only website launcher

Install the locked dependencies for both `scripts/crate-hosted` and `scripts/crate-local` (the latter provides the Markdown renderer). Set `CRATE_HOSTED_CONFIG` to an owner-only JSON file outside the checkout. Its fields are `origin`, `database`, `storageKeyFile`, `signingKeysFile`, `entries`, and `groupHosts`. Use absolute paths for the database and key files. The encryption key file contains 32 raw random bytes. The signing key file contains an array of ES256 private JWKs with stable key IDs. Keep these files out of Git.

Run `node scripts/crate-hosted/server.mjs` with the HTTPS reverse proxy forwarding the configured Host header to the service's loopback port (`PORT`, default 3000). This starts the browser workspace and discovery with document reads only. Keep the existing public catalog OAuth metadata and callback on their separate origin routes. See the [production preflight](../../docs/crate-production-preflight.md) for the baseline and remaining hosted acceptance.
