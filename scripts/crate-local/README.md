# Crate file browser and MCP

This loopback development service uses an agent-app-kit disposable PDS. It saves its Crate directory and browser sessions in a private SQLite file alongside the kit generation. Document contents stay on the PDS. Reuse the descriptor and lease to restart the same demo, or use a fresh lease for a separate demo. The service uses Node.js 22.13 or later for built-in SQLite. This service supports one group per lease, alongside separate named-invite Spaces.

From the worktree root, with the agent-app-kit Local AT test kit built, run:

```sh
export AAK_KIT_ROOT=/absolute/path/to/agent-app-kit
export CRATE_KIT_LEASE="crate-$(date +%s)"
export CRATE_KIT_DESCRIPTOR="$(
  node "$AAK_KIT_ROOT/local-test-kit/kit.mjs" start crate-filetree |
    node -pe 'JSON.parse(require("node:fs").readFileSync(0)).descriptor'
)"
node "$AAK_KIT_ROOT/local-test-kit/kit.mjs" lease crate-filetree "$CRATE_KIT_LEASE"
npm ci --prefix scripts/crate-local
CRATE_MARKETING_ROOT="$PWD/public" CRATE_SEED_DEMO=1 node scripts/crate-local/server.mjs
```

Open `http://127.0.0.1:18724/` and use a handle and password from the owner-only credentials file printed by the lease command. The demo owner and member have two Crates to browse. As member, open **Team Weekly Plan → weekly-plan → review-prep.md** to edit Markdown, preview formatting, and save. The outsider sees an empty directory. Change the port with `CRATE_LOCAL_PORT`.

With the stock harness, the kit broker’s Space authorization expires about 15 minutes after the lease is created. The renewable fixture below is the preferred harness for longer-running demos. The browser cookie survives browser and Crate service restarts, and the service renews expired browser access tokens using the PDS refresh token. The broker authorization has a separate lifetime. Use **Refresh Crates** after a membership change. Focusing the browser window also refreshes the directory.

For MCP usage and audience guidance, see the [agent guide](../../docs/crate-agent-guide.md). The service also exposes it as `crate://guide/agent`.

For MCP, connect a Streamable HTTP client to `http://127.0.0.1:18724/mcp`. For this loopback fixture, get a short-lived disposable PDS access token through the kit PDS's `com.atproto.server.createSession` and use it as the bearer token. Tool access is bound to the authenticated lease identity. Keep the credential file and tokens private. Setup and membership operations require the fixture steward identity and explicit confirmation.

| Operation | Input |
| --- | --- |
| `list_crates` | No input |
| `setup_space` | `name`, `mode` (invited or group), `key`, `confirm: true` |
| `connect_space` | `space`, `name`, `confirm: true` |
| `list_members` | `space` |
| `add_member` | `space`, exact `did`, `write`, `confirm: true` |
| `remove_member` | `space`, exact `did`, `confirm: true` |
| `list_documents` | `space` |
| `add_record` | `space`, `path`, `markdown` |
| `search_crate` | `space`, `query` |
| `get_record` | `space`, `uri` |
| `update_record` | `space`, `uri`, `expectedCid`, `markdown` |
| `delete_record` | `space`, `uri`, `expectedCid` |

The search reads live Space listings and returns up to 50 matches with stable URI, revision CID, path and author. Group membership uses the kit adapter. The expected-CID update and delete checks are serialized with this service's operations. The fixture broker does not pass atomic revision conditions upstream. The directory records Crates created through this service and checks current membership before listing or opening them. The pinned PDS Space listing only enumerates Spaces an account has written to, so it cannot discover read-only invites. Hosted work still needs Crate OAuth, discovery through group membership and named invite records, and an upstream conditional delete guarantee.

Stop the service and run `node "$AAK_KIT_ROOT/local-test-kit/kit.mjs" reset crate-filetree` to discard the dedicated fixture instance.

## Renewable fixture harness

For long-lived local browser acceptance, build the pinned kit fixture with the [Space renewal patch](../../tests/fixtures/crate-preview/kit-space-renewal.patch). It renews the broker's DPoP-bound OAuth grant and obtains a new signed Space credential when the cached one expires. Existing unpatched kit instances still need a fresh lease after expiry. Stop the demo and start a separate kit instance to switch binaries, since the PDS is in memory.

Use a vlPDS checkout containing the revision in the kit's build script. The commands below run from the Crate worktree with the kit dependencies installed and a compatible Rust toolchain on PATH.

```sh
export AAK_BUILD_DIR="$(mktemp -d)"
export CRATE_VLPDS_SOURCE=/absolute/path/to/vlpds
crate_patch="$PWD/tests/fixtures/crate-preview/kit-space-renewal.patch"
mkdir "$AAK_BUILD_DIR/source"
git -C "$CRATE_VLPDS_SOURCE" archive 91fa452993865b2f91ff5ed5b87fc28356796d0c |
  tar -xf - -C "$AAK_BUILD_DIR/source"
cp "$AAK_KIT_ROOT/local-test-kit/harness.rs" "$AAK_BUILD_DIR/source/tests/all/main.rs"
cp "$AAK_KIT_ROOT/local-test-kit/fixture.rs" "$AAK_BUILD_DIR/source/tests/all/local_at_fixture.rs"
(
  cd "$AAK_BUILD_DIR/source" || exit
  patch -p1 < "$crate_patch" &&
    CARGO_PROFILE_TEST_OPT_LEVEL=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_PROFILE_TEST_STRIP=none \
    cargo test --locked --no-run --test all --message-format=json > "$AAK_BUILD_DIR/build.json"
) &&
node --input-type=module -e '
  import { readFileSync, copyFileSync } from "node:fs";
  const dir = process.env.AAK_BUILD_DIR;
  const events = readFileSync(dir + "/build.json", "utf8").trim().split("\n").map(line => JSON.parse(line));
  const target = events.find(event => event.target?.name === "all" && event.executable);
  if (!target) throw new Error("Local fixture executable missing");
  copyFileSync(target.executable, dir + "/vlpds-harness");
'
```

Keep the resulting `AAK_BUILD_DIR` set when starting a fresh kit instance. `CRATE_FIXTURE_RENEW_SECS=1` at kit startup exercises the renewal path without a 15-minute wait. The normal interval is 10 minutes.

To reproduce the browser and MCP restart check, use a disposable instance whose descriptor is in `CRATE_TEST_DESCRIPTOR` and set `CRATE_PLAYWRIGHT_MODULE` to the absolute path to Playwright's `index.mjs`. When the instance was started with `CRATE_FIXTURE_RENEW_SECS=1`, set `CRATE_TEST_RENEWAL=1` to wait long enough to force broker renewal before restarting the browser. The test uses Chrome and creates a separate lease.

```sh
node tests/fixtures/crate-preview/restart-acceptance.mjs
```

## Rehearse the public and signed-in routes

Set `CRATE_MARKETING_ROOT` to the original crate.social marketing preview's public asset directory before starting Crate. The local service will serve those original assets at `/`, redirect the old `/library` and `/library.html` entry points to `/app/`, and serve the redesigned workspace at `/app/`. The workspace's browser sign-in and MCP both continue to use disposable accounts. [Hosted cutover checklist](../../docs/crate-release-checklist.md)
