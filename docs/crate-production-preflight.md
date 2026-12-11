# Community Crate production preflight

## Verified live baseline

| Surface | Observation |
| --- | --- |
| Riley landing | `https://crate.social/` serves Riley's story via Cloudflare and GitHub Pages. The Pages custom domain is owned by `collectivesocial/crate`. Latest successful landing workflow uses revision `787d3ec4d457e480282791de1782b7ad728f9143`. |
| Existing catalog identity | `/oauth-client-metadata.json` returns the public catalog client with callback `/account/` and catalog record scopes. It is separate from the Community Crate confidential client at `/oauth/client-metadata.json`. |
| Community Crate | `/app/`, `/oauth/client-metadata.json`, `/oauth/jwks.json` and `/mcp` returned 404 at the live apex. The private GitHub repo has no Pages deployment. Its main revision `e7f46f6` contains OAuth and discovery, plus the test-only PR #3. |
| Existing API | `https://api.crate.social/health` returned Cloudflare 525. The public repo's API workflow deploys a different app and did not report a successful run. |
| Candidate Group Host | `https://groups.grain.social/.well-known/did.json` verifies `did:web:groups.grain.social` and advertises an AtgrpGroupHost service. Its actor-membership route responds. No authorized Crate group or membership assertion was used. |
| Candidate PDS | `pds.crate.social` advertises its own OAuth issuer, requires invites, and recognizes `com.atproto.space.authorizeSpaceSync` as POST. That verifies route availability. Fresh credential minting still depends on the selected Space's actual authority and enabled access policy. |

[Verified Pages run](https://github.com/collectivesocial/crate/actions/runs/48713430261) · [Current catalog OAuth metadata](https://crate.social/oauth-client-metadata.json) · [Candidate Group Host service DID](https://groups.grain.social/.well-known/did.json)

## Prepared production build

The private repo now has a Node launcher for the read-only pilot. It preserves the repository's Riley page, serves the existing workspace with ATProto sign-in, and uses beta Spaces reads behind the viewer's current discovery and authorization checks. Local smoke verifies the launcher, configurable confidential metadata, public JWKS with no private key material, and private route denial for anonymous requests. The kit still qualifies discovery and revocation with its separate alpha adapter.

The release slot needs a private Node runtime behind TLS, configured with a persistent owner-only OAuth database, an encryption key, and separate P-256 OAuth key material. Provide the approved disposable group DID and authority, Crate Space URI, and exact named invitee DID. Configure only the verified Group Host for that group. MCP requires a separate issuer/client configuration and runtime; the previous fixture bearer token does not belong on a public endpoint.

## Cutover and rollback

Leave the apex Pages destination on the verified baseline. Route only the new Community Crate paths to its dedicated runtime. Check route precedence for legacy catalog endpoints before any change. Preserve the existing `/account/` and `/oauth-client-metadata.json` URLs. A recovery consists of removing or disabling only the new Community Crate path routes, leaving the existing Pages destination and catalog client intact. Record the actual router, release ID and rollback action before the first write.

No production route changes were applied in this preflight. No production account was signed in, and no credentials, grants, memberships, or documents were changed.

## Cloudflare workspace runtime

Use a dedicated Cloudflare Container for the existing Node app and a SQLite-backed Durable Object for OAuth state and session storage. Container disk is ephemeral by default. Preserve the browser's encrypted token envelope in the Durable Object and use an internal Worker binding bridge from Node. Keep OAuth signing and storage-encryption keys in runtime secrets. Make the store operations asynchronous and verify that callback state is consumed once and refresh-token rotation is serialized across requests and restarts. Use the Container's disk only for temporary data. [Container disk behavior](https://developers.cloudflare.com/containers/faq/#is-disk-persistent-what-happens-to-my-disk-when-my-container-sleeps) · [Container binding bridge](https://developers.cloudflare.com/containers/configuration/workers-connections/) · [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

Containers require Workers Paid, which starts at $5/month and includes usage allowances. With an existing Paid account there is no second plan charge for this app. Container compute is metered while running. Use idle shutdown and measure the disposable pilot before estimating overages. [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)

Route only Community Crate workspace paths through the new Worker. Roll back by removing those route bindings or restoring the previous Worker and Container versions while preserving the Durable Object namespace and keys. The Riley Worker, Pages origin, catalog OAuth callbacks, and all PDS and Chat routes stay on their existing bindings. Cloudflare hosting still requires the approved disposable Group Host, beta Space authority, and exact named invitee for live acceptance.

The current loopback launcher uses a file-backed SQLite store. Before assigning live routes, qualify the Container and Durable Object adapter with a forced container stop and restart, repeat a real OAuth sign-in and renewal, and verify revoked pilot memberships stay denied. Qualify hosted MCP independently.

## Hosted MCP prerequisites

- Give the Community Crate MCP server an exact HTTPS resource URI and an independent issuer or client registration. Publish protected-resource metadata and challenge unauthenticated calls. Verify audience, expiry, allowed tools, issuer and revocation with a supported OAuth client. Treat the connector and browser sessions as separately authorized identities.
- Bind each connector's subject to a separately approved upstream ATProto OAuth grant and scope. Group lookups require a service JWT with the Group Host DID as audience and the exact actor-memberships method. Document reads and discovery require a current beta Space credential for the selected Space. Test a host which supports both calls before admitting non-disposable users.
- The local MCP service exercises document and membership tools with disposable auth. The hosted launcher serves browser sign-in, discovery, file browsing and keyword search. It still needs a hosted MCP transport with issuer verification and separate upstream grant persistence. Hosted writes need their own scoped tools and atomic revision checks.
