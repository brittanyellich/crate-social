# Design: server-side per-crate index and search

Status: proposal (no implementation in this PR). Builds on the perf work in
#25 and the follow-ups (keep-warm, access-check cache, focus throttle, client
SWR cache).

## Problem

Every `list_documents`, `search_crate` and (indirectly) global search re-reads
the whole crate from the writers' PDSes: `listWriters`, then `listRecords` for
each writer, with full record values. The values are needed because `path` sits
inside the record, so `excludeValues` can't be used. Global search in the app
then calls `search_crate` once per crate. At the pilot cap of 100 crates ×
1,000 files a global search is 100 full scans, ~100 MB of Markdown pulled
through the container. The pilot also refuses crates over 1,000 records or 100
writers.

## Goals

- `list_documents` and `search_crate` answer from a local index plus a cheap
  delta check. Their cost stops growing with crate size.
- One `search` call across all of a viewer's crates, server-side.
- Private data stays private: encrypted at rest, never answered for someone who
  isn't currently admitted, purged when access ends.
- Safe rollout behind a flag. The index can be thrown away at any time and
  rebuilt from the PDSes, which stay the source of truth.

Non-goals: offline/edge search, cross-crate ranking quality beyond keyword
match, indexing blobs.

## Where it lives: one Durable Object per crate (SQLite), not D1

New DO class `CrateIndex`, addressed `env.CRATE_INDEX.getByName(space)`. It's
reached from the container the same way the vault is: an outbound intercept
(`crate-index.internal` → `IndexBridge` WorkerEntrypoint), never a public route.

Why DO SQLite over D1:

| | DO SQLite (per crate) | D1 (one DB) |
|---|---|---|
| Isolation | Physical per crate. A bug in a query can't read another crate's rows. Purge = `deleteAll()`. | Logical only (`WHERE space = ?` on every query) |
| Concurrency | Single-threaded per crate, so refreshes serialize naturally, no locking | Need our own refresh locks |
| Size | 10 GB per object; a 1,000-file crate is a few MB | 10 GB per DB *total* across all crates |
| Latency | Co-located compute and storage; one round trip from the container | Extra hop; read replicas don't help writes |
| Cost | Included in the Workers Paid DO allowance (we already use DO SQLite for the vault) | Similar at this scale |
| Ops | Same pattern as `OAuthVault`; migration `new_sqlite_classes: ["CrateIndex"]` | New binding and migration tool |

D1 would only win for analytics across all crates, which we don't want for
private data anyway.

## Schema (inside each `CrateIndex` object)

```sql
CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB);
-- k: 'space', 'key_version', 'space_rev' (writers cursor), 'refreshed_at',
--    'last_admitted_read_at', 'schema' (=1)

CREATE TABLE repos (
  repo TEXT PRIMARY KEY,         -- writer DID (public: it's in the writer set)
  rev TEXT,                      -- repo revision we're synced to
  state BLOB,                    -- LtHash RepoHead.state for syncRepo
  updated_at INTEGER
);

CREATE TABLE docs (
  repo TEXT NOT NULL,
  rkey TEXT NOT NULL,
  cid TEXT NOT NULL,             -- needed by syncRepo's CidLookup
  sealed BLOB NOT NULL,          -- AES-GCM({path, createdAt, size, title}) - no markdown
  PRIMARY KEY (repo, rkey)
);

CREATE TABLE terms (             -- blind keyword index
  token BLOB NOT NULL,           -- HMAC-SHA256(searchKey, normalized term)[0..16]
  repo TEXT NOT NULL,
  rkey TEXT NOT NULL,
  field INTEGER NOT NULL,        -- 0 = path, 1 = body
  hits INTEGER NOT NULL,
  PRIMARY KEY (token, repo, rkey, field)
) WITHOUT ROWID;
CREATE INDEX terms_doc ON terms(repo, rkey);
```

Markdown bodies are **not stored**. They're tokenized during refresh and thrown
away. `get_record` still reads the live record from the PDS, as today.

## Encryption at rest and keys

The same approach as the OAuth vault (`oauth-storage.mjs`): the DO only ever
holds ciphertext or keyed hashes. All keys live in the container's runtime
secrets and are never in the DO's env.

- New secret **`CRATE_INDEX_KEY`**: 32 random bytes, base64. It's separate from
  `CRATE_OAUTH_STORAGE_KEY`, so it can be rotated or revoked independently.
  Store it in **1Password** (item "Crate prod – index key") and as a
  Cloudflare Worker secret (`wrangler secret put CRATE_INDEX_KEY`). It's passed
  to the container in `CrateWorkspace.start()` like the other secrets. Never in
  the repo.
- **Per-crate keys** via HKDF-SHA256(`CRATE_INDEX_KEY`, salt = space URI, info =
  `crate-index/v1/seal` or `…/search`):
  - `sealKey`: AES-256-GCM for `docs.sealed`, AAD = `[space, repo, rkey]`, so
    rows can't be swapped between crates or documents.
  - `searchKey`: HMAC for `terms.token`.
  Per-crate keys mean a leaked object reveals nothing about other crates, and
  equal words in different crates hash differently.
- **Rotation:** `meta.key_version`. Index keys are derived as
  `CRATE_INDEX_KEY_v{n}`. On mismatch the object is wiped and rebuilt (it's a
  cache). Rotation is just: add the new key, bump the version, redeploy.
- **Crypto-shredding:** losing or rotating `CRATE_INDEX_KEY` makes every index
  unreadable. That's safe, because indexes rebuild from the PDSes.
- **Leakage we accept:** the blind index shows term frequency and co-occurrence
  shape inside one crate to someone with raw DO storage access, and repo DIDs
  are plaintext (they're also visible to any member via `listWriters`). Paths,
  titles and terms are not readable without the key.

## Access: membership re-checked on every read

The index is per crate, not per viewer: every admitted viewer may read all of
it. Every HTTP/MCP read path does:

1. `discovery.check(viewer, space)`: the live check, or the ≤30 s cached
   success from the access-cache PR. A denial or `incomplete` → 403/503 *before*
   the index is touched. The container never sends a query to `CrateIndex` for
   a viewer who didn't pass.
2. The index request is made by the container with a per-request bridge token
   (the bridge accepts only container-origin calls, like `VaultBridge`). The DO
   itself has no notion of viewers and never decides access.
3. `meta.last_admitted_read_at` is updated (used for idle purge).

Global search runs `discovery.list(viewer)` once, then queries only the
admitted crates, with bounded concurrency (8).

## Purge on removal

| Event | Action |
|---|---|
| Owner revokes/removes a member (Crate UI, `removeMember`) | access-cache `forget(space, did)` (already shipped). The index stays, because other members still read it, and the removed viewer fails step 1. |
| `listWriters` yields `repoRemoved` for a repo | delete that repo's `docs`, `terms`, `repos` rows in the same refresh |
| Space deleted / `SpaceNotFound` / `SpaceDeleted` on refresh | `deleteAll()` on the object |
| Last owner/member loses access (refresh mint fails `NotAuthorized` for the refreshing viewer *and* no other admitted read for 24 h) | `deleteAll()` |
| No admitted read for 14 days | alarm → `deleteAll()` (rebuilt on next open) |
| Key version mismatch | `deleteAll()` and rebuild |

A refresh always runs with **the requesting viewer's own credential** (minted
by `check`). The index never holds or reuses a credential, so a refresh can't
see more than that viewer could.

## Incremental refresh (APIs in `@atproto/lex-space@0.1.1`, `dist/space-reader.d.ts`)

On each `list_documents` / `search_crate` (not on a timer), if `refreshed_at` is
older than 15 s:

1. **Writer delta**, `SpaceReader.writers({ cursor: meta.space_rev })`
   (`listWriters` with an exclusive `spaceRev` cursor): yields only repos
   updated since, as `repoWrite` or `repoRemoved`, in ascending `spaceRev`.
   Store the highest `spaceRev` seen.
   - The typings note: *"Removals may be forgotten by the space host after 72
     hours, so with an older cursor, list the whole writer set instead, and drop
     the repos missing from it."* → if `refreshed_at` is older than 72 h, list
     all writers without a cursor and drop any `repos` row that's missing.
2. **Per-repo delta** for each changed repo: `SpaceReader.pullRepo({ repo,
   head: { rev, state }, lookup })`. `lookup(collection, rkey)` reads
   `docs.cid`. `pullRepo` uses `syncRepo` (built on `listRepoOps({ since:
   rev })`, the repo op log, with the commit MAC-verified on every page) and
   falls back to `getRepoSnapshot` on a `RepoGapError`. It returns:
   - `type: 'changes'` → apply each `RecordChange` (`cid: null` = delete; else
     upsert `docs` and re-tokenize `record` into `terms`).
   - `type: 'snapshot'` → replace all of that repo's rows.
   - `type: 'empty'` → drop the repo's rows.
   Then store the new `head.rev` and `head.state`.
3. Only `social.crate.experimental.document` records that pass the same
   `showRecord` validation are indexed.

This makes a steady-state refresh 1 `listWriters` call plus 1 `listRepoOps`
per *changed* repo (usually 0–1), instead of W × P `listRecords` pages. The
first build of a crate costs about the same as today's scan, once. Records from
`pullRepo` are verified against the repo commit (MAC). That's stronger than
today's unverified `listRecords`.

Concurrent refreshes for one crate serialize in the DO: the container sends
`refresh-begin` and gets a lease. A second caller waits for it or reads the
current index if the lease is fresh.

## Search API

Tokenization (shared by indexing and queries): NFKC → lowercase → split on
non-letter/digit → drop tokens < 2 chars. Also index prefixes of each token
(3..12 chars), so `plan` matches `planning`. This replaces today's substring
match (`includes`), a small behavior change that's called out in the release
notes. Query = AND of tokens. Score = Σ hits, path hits weighted ×5. Ties →
newest `createdAt`.

HTTP (same `/api/operations/:name` pattern, same origin check):

- `search_crate { space, query }` → unchanged response shape
  `{ matches: [{ uri, cid, path, authorDid, authorHandle, createdAt, canEdit }] }`,
  answered from the index. Limit 50.
- **new** `search { query, limit?: ≤50 }` → `{ matches: [{ space, crateName, …same
  fields }], incomplete }`, across all admitted crates. The app's global search
  switches from N calls to one.

MCP (`mcp.mjs`):

- `search_crate` keeps its schema. The description gains "Matches whole words
  and word prefixes in paths and Markdown." It returns `uri` + `path`, and agents
  call `get_record` for content (unchanged).
- Add `space` as optional: when omitted, search all of the agent's crates. This
  is one tool, so no new tool name for agents to learn.

No document content is ever returned from the index. Snippets, if wanted later,
come from a live `get_record`.

## Scale (100 crates × 1,000 files)

- Per crate: 1,000 `docs` rows × ~300 B sealed ≈ 0.3 MB. Terms: ~1,000 docs ×
  ~150 distinct tokens (+ prefixes ×~3) ≈ 450k rows × ~60 B ≈ 27 MB. Under
  the 10 GB DO limit; 100 crates ≈ 2.7 GB in total across objects.
- Query: one indexed lookup per query token, then a join on `(repo, rkey)`, a
  few ms. Global search = 1 discovery list (or cached checks) + 100 parallel DO
  queries (8 at a time) ≈ 13 × ~20 ms ≈ 250 ms, instead of 100 full scans
  (tens of seconds and ~100 MB transfer).
- `list_documents`: 1 check + 1 `listWriters` delta + 1 DO read (~50 ms local),
  instead of W × P `listRecords`. The 1,000-record / 100-writer pilot caps can be
  lifted to e.g. 20,000 / 1,000 after measuring.
- First build of a 1,000-doc crate: same as today's scan (≈1 s), once per crate.
  It's triggered by the first open, never in bulk.
- DO pricing: storage $0.20/GB-month beyond included 5 GB, rows read/written
  within the Workers Paid allowance at this scale. Verify against
  developers.cloudflare.com/durable-objects/platform/pricing before rollout.

## Threat model

| Threat | Mitigation |
|---|---|
| Removed member keeps reading via the index | Membership check before every index read. Revocations through Crate purge the check cache at once. Revocations made elsewhere are visible within ≤30 s (access-cache TTL). |
| Cross-user / cross-crate leakage via a query bug | One DO per crate (physical isolation). The container picks the object by the `space` that passed `check`. AAD binds rows to space/repo/rkey. |
| Cloudflare storage compromise / snapshot leak | AES-GCM sealed metadata; blind HMAC tokens with per-crate keys; key only in container secrets + 1Password |
| Public route to the index | None. Only via outbound intercept from the container (same as the vault). Worker route list unchanged. |
| Poisoned index (forged records) | Index only from `pullRepo` (MAC-verified commits) + `showRecord` validation. The index is a cache: wipe and rebuild. |
| Stale data after a delete | `cid: null` changes delete rows. A delete outside the op-log window → `RepoGapError` → snapshot replace. 72 h writer-cursor rule. |
| Frequency analysis of blind tokens | Accepted, scoped to one crate, needs storage access and offline guessing. Revisit if crates get very large or sensitive. |
| Key loss | Indexes become unreadable → rebuild. No user data is lost (PDS is the source of truth). |
| DoS via huge crates | Per-refresh time budget (12 s) and op caps. Partial builds are marked incomplete and continue on the next request. |

## Rollout

1. PR A: `CrateIndex` DO + bridge + migration (`v2: new_sqlite_classes:
   ["CrateIndex"]`), unused. Safe to auto-deploy.
2. Brittany: generate `CRATE_INDEX_KEY` (`openssl rand -base64 32`), save it in
   1Password, `wrangler secret put CRATE_INDEX_KEY` (workspace worker). Add
   `CRATE_INDEX_ENABLED=false` var.
3. PR B: indexing + `search_crate` from the index, **shadow mode**: serve the
   live result and compare with the index in the background, logging mismatch
   counts only (no content).
4. Flip `CRATE_INDEX_ENABLED=true` for `list_documents`/`search_crate`; then PR C
   adds the cross-crate `search` and the app switches global search to it.
5. Lift the pilot caps after a week of clean metrics.

## Rollback

- Set `CRATE_INDEX_ENABLED=false` → every path falls back to the live scan (the
  code stays). No data migration is needed in either direction.
- To erase indexes: bump `key_version` (objects self-wipe on next touch) or
  rotate `CRATE_INDEX_KEY` (all ciphertext unreadable at once). Idle alarm deletes
  the rest within 14 days.
- Removing the DO class later needs a `deleted_classes` migration, which drops
  all its storage.

## Open questions

- Snippets/highlights would need content. Fetch them live per result, or store
  sealed bodies (bigger leak surface)? Proposed: live.
- Should idle purge be shorter (e.g. 3 days) for private (single-owner) crates?
- Group crates: a Group Host membership change isn't visible in the Space op
  log. It relies on the per-read check (≤30 s window).
