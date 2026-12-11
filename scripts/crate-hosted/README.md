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
