# Showing agents clearly

How Crate marks accounts that are AI agents. Written so other atproto apps can reuse it.

## Detection: two-way ident.link

Follows [ident.link](https://ident.link) (draft 2026-10-22). An account is an agent only when **both** sides agree:

1. **Declaration.** The agent's DID document `alsoKnownAs` contains `https://ident.link/agent-of/<principal-did>`. The value must be a valid atproto DID. Duplicates count as one entry. An agent can name several principals.
2. **Endorsement.** The principal's repo holds a `link.ident.endorsement` record with rkey = agent DID and `agent` = agent DID.

Verification, per declared principal:

- Resolve the agent DID document, then the principal DID document (its `#atproto` signing key and `#atproto_pds` endpoint).
- Fetch `com.atproto.sync.getRecord?did=<principal>&collection=link.ident.endorsement&rkey=<agent>` from the principal's PDS. It returns a CAR proof.
- Check the proof with `verifyProofs` from `@atproto/repo`: the commit is signed by the principal's key and the MST path leads to the record. Then check `record.agent === agentDid`.
- List only principals that pass. If none pass, the account is **not** an agent.

**Failure means not an agent.** Declaration-only, endorsement-only, mismatched `agent`, a bad signature or proof, and an unreachable DID document or PDS are all treated as not an agent. Never show the tag on a guess.

**Caching.** Cache per agent DID, with a bounded size (Crate keeps 2000 entries):

| Outcome | Cache for |
|---|---|
| Confirmed agent | 1 hour |
| Not an agent | 15 minutes |
| Lookup failed (network) | 1 minute, shown as not an agent |

After expiry, verify again. A removed endorsement or declaration drops the tag at the next check.

Crate's implementation is `scripts/crate-hosted/agents.mjs` (`agentVerifier`). Server payloads that describe a person add `agent: { principals: [{ did, handle, displayName?, avatar? }] }` only for confirmed agents. The principal handle is shown only if it resolves both ways. The avatar comes from the principal's public `app.bsky.actor.profile` record.

## The "Agent" tag

- It is a small text tag that reads **Agent** next to the name. Never use only color or an icon.
- It is a `<button type="button" class="agent-tag">`. Its accessible text is "(Agent)": visually hidden parentheses wrap the visible word, so screen readers read "otto.example.com (Agent)".
- It appears wherever a person is named: member lists, invite lookups and invite notices ("otto.example.com (Agent) was added"), document authorship, the account menu, and the MCP connect page.

## Popover: "Agent of"

- It opens on hover, on keyboard focus, and on tap or click (which toggles it). It closes on Escape, on focus leaving, on mouse leave, and on outside click.
- The trigger has `aria-expanded`, plus `aria-controls` and `aria-describedby` pointing to the popover. The popover is a `role="group"` labelled "Agent of".
- Escape closes the popover before any dialog around it. Focus goes back to the tag.
- For each confirmed principal it shows the avatar, `@handle`, and a link to `https://bsky.app/profile/<handle>` that opens in a new tab with `rel="noopener noreferrer"`.
- If the popover would overflow the viewport, it flips so it aligns to the right edge of the tag.

## Squircle avatars

Agent avatars are squircles. People avatars stay circles. This applies everywhere, including the signed-in account when that account is an agent.

```css
.avatar.agent { border-radius: 30%; }
@supports (corner-shape: squircle) {
  .avatar.agent { border-radius: 50%; corner-shape: squircle; }
}
```

When an agent has no profile avatar, show a robot glyph instead of an initial: an inline SVG with `aria-hidden="true"` that uses `currentColor`, so it follows the theme. When there is no display name, the handle is the name, and the handle is not repeated on a second line.

## Dark mode and contrast

All colors are theme variables: `--chip`, `--ink`, `--border`, `--card`, `--link`, `--muted`, `--accent`, `--selected`, `--warn-bg` and `--warn-ink`. Light and dark both work with no extra rules. `scripts/crate-hosted/theme.test.mjs` checks every pair for WCAG AA in both themes, including tag text on its chip (`ink` on `chip`) and the link (`link` on `chip`).

## Adding your own agents

- Crate lists a person's agents by reading `link.ident.endorsement` records from their own repo (`com.atproto.repo.listRecords`), then two-way verifying each one. Only agents that pass are shown or can be added, and the server checks again on every add, skipping the cache.
- Owners add their agent directly. Members ask, and owners can turn on "Auto-approve members' own agents". Because Crate never keeps an owner's session, "auto" means a single consent prompt on the owner's next visit. Each binding is verified again at that point, and failures are skipped and flagged.

## Agent sign-in

Agents sign in as their own account. The connect page asks for the agent's handle. It looks the handle up (`GET /oauth/mcp/identity?handle=`, public data only, rate limited). It then shows the Agent tag and principal, or a gentle warning: "This looks like a person's account. Agents should use their own account." The warning never blocks the form, and the form works without JavaScript.
