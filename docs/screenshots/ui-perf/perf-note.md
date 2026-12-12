# Crate /app/ load: measurements and design note (2026-12-11)

## Boot sequence before this change (hosted, signed in)

1. `GET /app/` (HTML, `private, no-store`), ~100 ms TTFB on prod.
2. Parsing `crate.css` and `crate.js` → requests for both. crate.js module imports `/assets/markdown-it.js` (45 KB br) and `/app/handle-typeahead.js` are only found once crate.js arrives. crate.css then requests 2 fonts (70 KB). That's **3 serial static round trips**, and every one is `Cache-Control: public, max-age=0`, so every visit revalidates all 6 assets (~100 ms each on prod).
3. `GET /api/session`: vault DO read (cookie → identity) + `oauth.restore` (vault DO read; refreshes the token if it's stale) + cached profile (PLC + PDS getRecord on a miss, 1h in-memory cache).
4. **After** session: `list_crates` and `can_create` run in parallel.
   - `list_crates` = `discovery.list`: 1 vault/registry read, then for **each crate in turn**: DID resolve ‖ `getDelegationToken` (viewer PDS, DPoP), then `authorizeSpaceSync` (Space authority). Group crates add `getServiceAuth` + Group Host pages (once per host).
5. Click a crate → `list_documents`. This called `find()` twice (once directly, then inside `records()` → `open()`). **Each `find()` ran the full `discovery.list`, so it minted a credential for every crate C**, then minted the reader's own credential, `listWriters`, and called `listRecords` for **each writer one after another**. The server fetches full records (path is inside the value, so `excludeValues` can't be used yet), then removes `markdown` before replying. The client already gets metadata only.
6. Click a file → `get_record`: `open()` (full discovery) + getRecord + another full `find()`.

Remote calls per operation (L = per-call latency; W = writers; P = pages):

| op | before | after |
|---|---|---|
| list_crates | 1 + 3C calls, **C·2L serial** | same calls, ⌈C/8⌉·2L |
| list_documents | 2 + **6C** + 3 + 1 + W·P, ≈ (4C+3+W·P)·L serial | 1 + 3 + 3 + 1 + W·P, ≈ (4+P)·L (writers in parallel) |
| get_record | 2 + 6C + 3 + 1 | 1 + 3 + 3 + 1 |
| search_crate (per crate, ×C from client) | 1+3C … | 1+3+3+1+W·P |

## Live measurements (prod, signed out)

- `/app/` TTFB 100–106 ms (warm; DNS 2 ms, TLS 42 ms), 22 KB.
- `/api/session` 401: 104–177 ms. The container is already warm; most of this is Worker → DO → container.
- Assets (br): crate.js 10 KB, crate.css 6.3 KB, markdown-it.js 45 KB, typeahead 1.6 KB, inter 48 KB, space-grotesk 22 KB. All `public, max-age=0` with weak ETag, ~100–250 ms each.
- Container: `max_instances: 1`, `instance_type: basic`, started from a plain Durable Object (`ctx.container.start`) with no `sleepAfter`. It stops when the DO is evicted after idle, and the next request waits for container boot plus Node startup. The Worker retries `port.fetch` up to 40 × 250 ms (10 s budget). I couldn't trigger a cold start from outside without idling the instance. Expect several seconds after quiet periods.

## Simulated signed-in load (150 ms per remote call)

Server: the real `discovery.mjs` + `workspace.mjs` with stubbed network (`/private/tmp/crate-perf-sim.mjs`).

| scenario | list_crates | list_documents | get_record |
|---|---|---|---|
| C=3, F=20, W=2, before | 1056 ms / 10 calls | 2864 ms / 26 calls | 2565 ms / 24 calls |
| C=3, after | **455 ms** / 10 | **1059 ms / 10** | **906 ms / 8** |
| C=100, F=1000, W=10, before | 30.3 s / 301 | 62.6 s / 616 | 61.1 s / 606 |
| C=100, after | **4.1 s** / 301 | **1.06 s / 18** | **0.91 s / 8** |

Browser (Playwright against the real hosted server for static files, +100 ms per asset; API latencies from the sim; `/private/tmp/crate-perf-shots.mjs`):

| milestone | before | after |
|---|---|---|
| crates listed | 2180 ms | 1141 ms |
| file tree (after clicking crate) | 5530 ms | 2463 ms |
| document (after clicking file) | 8349 ms | 3767 ms |

Critical path before: HTML → JS → session (300) → list_crates (C·300) → [click] list_documents (2×C mints + reader + W listRecords serial) → [click] get_record (2×C mints). Opening a file was O(C). That's why it was slow even with 3 crates: ~6 serial credential mints per open.

## Shipped in this PR (quick wins)

1. `discovery.check(viewer, space)` applies the same rules as `list`: registry entry, owner/recipient DID match, Group Host membership, and a fresh `renew: true` credential mint. It does this for the one crate being opened. `find()` uses it once per operation, and duplicate finds are removed. Access is still enforced live on every read.
2. `discovery.list` mints credentials 8 at a time. Group Host lookups are shared per host (a promise per host).
3. `listRecords` runs in parallel across writers. The 1000-record cap and 10-page cap are unchanged.
4. The client asks for `/api/session` and `list_crates` in parallel. "Loading files…" placeholder while a crate opens.
5. Static assets have content-hashed `?v=` URLs (hash of all app files + markdown-it, computed at server start). crate.js imports and crate.css font URLs are rewritten to match. Matching `v` gets `public, max-age=31536000, immutable`; anything else gets `no-cache` + ETag. `/app/` stays `private, no-store`. The HTML adds `modulepreload` for markdown-it/typeahead and preloads Inter, so all statics load in one round trip.

Not changed: OAuth restore per request. `oauth.restore` reads the encrypted vault (DO round trip) and refreshes the token when needed. Caching the restored session in memory per container would save ~1 DO round trip per API call. It would also keep a decrypted token set in process memory longer and complicate logout/revocation. Leave it for the cache-layer work.

## Next steps (ranked impact / effort)

1. **Keep the container warm** (high / low): use `@cloudflare/containers` `Container` with `sleepAfter` (e.g. 30 min), or a cron ping to `/api/session`. Removes the multi-second cold start that likely explains the worst loads Brittany sees.
2. **Cache credentials for a short time per viewer+space** (high / medium): `list_crates` remints every credential (`renew: true`) on every focus/refresh. A credential stays valid until `renewAt`. Keep the membership check "live within N seconds" (e.g. 60 s, in memory, per viewer DID, never shared across users) so repeat calls cost 0 remote calls. Revocation then takes up to N seconds; that bound has to be stated.
3. **Lighter `list_crates` on focus** (medium / low): today every window focus re-lists. Debounce (≥60 s) or render cached results first and refresh in the background.
4. **Client stale-while-revalidate (IndexedDB)** (high perceived / medium): store the crate list and file metadata per viewer DID and render them right away, then revalidate. Privacy: key the store by DID, clear it on sign-out and on a 401/403 for that space, store metadata only (paths, never markdown), and drop any space missing from a fresh `list_crates`. Names and paths of private Spaces live on the user's device; acceptable for the user's own browser, but call it out.
5. **Server index in DO/SQLite, refreshed incrementally** (very high at scale / high). Spaces support this: `listWriters` takes a `spaceRev` cursor (only repos updated since; removals kept 72 h, after which you do a full re-list), `getLatestCommit`, and `listRepoOps({ since })` / `syncRepo` (verified op log with MAC) for per-repo deltas. A per-Space index (path, rkey, cid, author, rev) would turn `list_documents` into a single local read plus a cheap delta check. Constraints for private Spaces:
   - Check membership on every read before returning from the index (the `check` above, or the cached version from item 2). The index never answers for a viewer who isn't currently admitted.
   - Encrypt at rest like the OAuth vault: AES-GCM with a per-Space key wrapped by the storage key. Paths and content are private data.
   - Purge on removal: when `repoRemoved`, a Space deletion, or an owner revoke is seen, delete that repo's or Space's rows. Purge the whole Space when no admitted viewer has refreshed it within a TTL.
   - Never cross-user: the index is per Space, not per viewer. That's fine because every viewer admitted to a Space may read all of it. Any per-viewer data (crate lists, credentials) stays keyed by DID.
   - Scale: C=100 → index lookups are O(1) per op. F=1000 → one SQL query. The current 1000-record pilot cap can go.
6. **Metadata-only listing at the source** (medium / medium): `listRecords` supports `excludeValues`, but `path` is in the record value. Options: put the path in a separate small metadata record, or use the index above. Until then the server still downloads full markdown to list files. It's only removed from the response.
7. **Search** (medium / high): on demand today, C × full scan from the client (`search_crate` per crate). Short term: one server `search_all` that fans out with bounded concurrency. Long term: build an FTS table inside the encrypted per-Space index (SQLite FTS5 in the DO), updated from the op log. Same purge rules apply.
