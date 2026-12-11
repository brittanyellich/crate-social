# Crate release checklist

## 1. Make the local preview reliable

- Keep the same disposable account, Space URI, document CID, and browser session through browser restart, service restart, and kit authorization renewal. Force the renewal path in acceptance. Verify that refreshing the file tree and searching through MCP still work after renewal.
- Verify named invite and Atmosphere Groups join and removal. Use a steward, admitted reader or writer, and outsider. Verify that removal clears the file tree and blocks cached or fresh reads. Verify document add, search, stale-CID rejection, and deletion through MCP and the browser's read path.
- Connect a fresh MCP client using the [agent guide](crate-agent-guide.md). Confirm tools and guidance are discoverable. Exercise a path collision, a refused write, and a steward action with an exact target.

## 2. Connect hosted sign-in and Space discovery

- Establish which repo and service own the crate.social file browser and MCP endpoint. Register the Crate OAuth clients, declare narrow Space grants, keep refresh credentials server-side, and test browser and MCP sessions independently. Keep fixture accounts and controls on loopback.
- Discover compatible Spaces from Atmosphere Groups memberships and the user's accepted named invitations. The pinned PDS's Space listing omits Spaces a reader has never written to. Resolve each destination against its authority and verify current access before showing names or documents. Keep an explicit connect flow for an existing Space when discovery cannot find it.
- Use the minimal experimental document Lexicon as the pilot record shape. Confirm the Space type and namespace ownership before publication. Require a provider-supported atomic conditional delete to honor the expected CID under concurrent edits. Keep keyword search scoped to one Space for the first pilot.

## 3. Ship a small invite-only pilot

- Test with disposable hosted accounts only after choosing a staging host and authorizing hosted checks. Cover one Groups-backed Crate, one named-invite Crate, and one outsider. Verify return after a restart and access changes across both the website and MCP, including invite acceptance by a read-only account.
- Publish the agent guide alongside the MCP endpoint. Link it from Crate setup and give agents the endpoint and authorization instructions. Treat Chat excerpt consent, public discovery, and skill sharing as follow-on work.
- Review hosted acceptance evidence before deciding when to publish the Lexicons or open the pilot on crate.social.

## Signed-in route cutover

| Route | Pilot behavior |
| --- | --- |
| `/` | Keep the existing public Riley story and artwork. Send **Open Crate** or **Sign in** to `/app/`. Keep the story available after a prior visit. |
| `/app/` | Open the authenticated Crate workspace after callback. Signed-out visitors get a sign-in entry point. Validate the return target as a same-origin app route. |
| `/library`, `/library.html` | For the pilot, route old library entry links to the workspace. Inventory bookmarked listings and decide whether to redirect individual public listing URLs to equivalent entries on agentapps.at before removing old routes. |
| `/mcp` | Use independent connector authorization for this exact HTTPS resource. Verify auth challenge, scopes, tool discovery, grant revocation and failure isolation from the browser session. |
| PDS, Chat and identity infrastructure | Keep their existing routing, OAuth audiences and DNS. The workspace cutover concerns the apex browser app. |

The local rehearsal mounts the existing marketing assets at the apex and the redesigned workspace at `/app/`. It redirects the old library entry locally without modifying the marketing source. The hosted cutover also needs the marketing CTAs and prior-visit redirect updated in the intended website repository.

### Pilot change boundaries

1. Workspace and route split. Move the reviewed three-pane UI to the intended website repo, preserve the marketing assets, and test old entry routes and OAuth return paths.
2. ATProto sign-in and discovery. Exercise issuer and PDS resolution, browser renewal, a Group Host query with current group membership, and named invite readback for a member who has never written to that Space. Keep authorization checks behind the file tree and search as well as in discovery.
3. MCP and staging acceptance. Use a separate MCP authorization grant and verify browser edits are visible to an authorized agent. Revoke the grant and each membership type independently, then retry browser and MCP reads. Verify the public apex signed out and the signed-in workspace after restart.

Review these as focused changes in the intended private repository. Record CI and review outcomes per change. Advance staging only with deployment authorization.
