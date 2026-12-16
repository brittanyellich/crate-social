# Turn on the search index

The index code is on main but off. It needs a key and the `CRATE_INDEX_ENABLED`
flag. Do these from a checkout of main, signed in to Wrangler (`npx wrangler login`)
on the Cloudflare account that runs crate.social.

## 1. Create and set the key (once)

Try it first without touching Cloudflare:

```sh
node scripts/generate-index-key.mjs --dry-run --out /tmp/crate-index-key-test.json
rm /tmp/crate-index-key-test.json
```

Then for real:

```sh
node scripts/generate-index-key.mjs
```

This:
- generates a 32-byte key,
- writes it to `~/crate-index-key-YYYYMMDD.json` (owner-only; it refuses to
  overwrite an existing file),
- sets it as `CRATE_INDEX_KEY` on the `crate-workspace` Worker through
  `wrangler secret put` (the value goes in on stdin, never on the command line).

Then:
1. Save the value in 1Password as **"Crate prod – index key"**.
2. Delete the file: `rm ~/crate-index-key-YYYYMMDD.json`.

Setting the secret makes Cloudflare roll out a new version of the Worker. With
the flag still `"false"`, nothing changes for anyone.

## 2. Flip the flag (a one-line PR)

In `deploy/workspace/wrangler.jsonc`, change

```jsonc
"vars": { "CRATE_INDEX_ENABLED": "false" }
```

to `"true"`, open a PR, and merge it. The merge deploys. Use a PR rather than the
Cloudflare dashboard, because every deploy resets dashboard variables to the file.

## 3. Check it

- After the deploy (allow 3–5 minutes for the container swap), `/api/session`
  while signed in includes `"indexedSearch": true`.
- Searching in the app sends a single `search` request.
- Worker logs (`npx wrangler tail crate-workspace`) show no repeated
  "Crate index disabled" or "Crate index unavailable" lines. "Disabled" means the
  key is missing or not 32 bytes of base64; search keeps working the old way.
- Each crate builds its index the first time someone opens or searches it. Until
  then, search works the old way.

## Undo

- Turn it off: a PR setting the flag back to `"false"`.
- Wipe all index data: run the script again (it makes a new key and replaces the
  secret; update 1Password). Each index wipes itself the next time it's opened.
  With the flag left off, indexes delete themselves after 14 idle days.
