# Riley landing on Cloudflare

The source in `public/index.html` is the Riley landing from the existing Pages deployment at revision `787d3ec4d457e480282791de1782b7ad728f9143`. The release build changes only the logo and artwork URLs so Cloudflare can serve them under a dedicated namespace. Catalog and directory links retain their existing destinations.

```sh
node deploy/landing/build.mjs
wrangler deploy --dry-run --config deploy/landing/wrangler.jsonc
wrangler deploy --config deploy/landing/wrangler.jsonc --var "LANDING_REVISION:$(git rev-parse HEAD)"
```

Only the exact `crate.social/` Worker route and `crate.social/community-landing/*` belong to this release. The existing apex DNS origin and all other route bindings stay in place. The legacy account and catalog OAuth endpoints remain on Pages. The signed-in Community Crate workspace and its MCP are separate releases.

Before changing the live routes, record the current Worker route inventory and verify the Pages fallback. After release, check the root revision header, Riley's story, published art, and the legacy account, library, and OAuth metadata URLs. On the first release, rollback means removing only the two Worker route entries pointing to `crate-riley-landing` so the existing Pages origin serves the root again. Later releases can roll back to a known-good version of that dedicated Worker.
