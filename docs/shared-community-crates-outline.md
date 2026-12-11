# Shared community Crates

**Local product and design outline for Brittany · December 10, 2026**

## Start with Riley’s weekly plan

Riley asks her agent, “Make a weekly plan around my meetings and three priorities.” The preview follows that plan from an agent’s database into Riley’s own account. A replacement agent can pick it up when Riley grants access. Then Riley, Sam and Mo share a plan with an attributed priority, meeting and task. The next scene should show how a decision becomes part of that plan and how another agent finds it later. [Existing Riley story](../public/index.html#L187)

1. **Save the decision.** In the team room at `chat.crate.social`, Sam writes “Let’s move the onboarding review to Thursday at 2.” Mo agrees and Riley confirms. Riley selects Sam’s line and opens **Save to Crate**. The drawer shows the selected text, speaker, destination, and who could see the saved item. Riley can save a standalone decision in her own words or request approval for the exact quote. She chooses **Team Weekly Plan** and sends Sam an approval request for the quote and that audience. Sam approves. Riley’s Planner Agent saves “Onboarding review moved to Thursday at 2” and attaches the approved line as a room-restricted source. The rest of the exchange stays in chat.
2. **Add context.** Sam’s Calendar Agent adds a linked note with the time zone and a prep deadline using its team grant. Mo’s Project Agent adds the onboarding draft link after Mo confirms it is shareable with the team. Each contribution keeps its own author and points at the decision. When Riley switches agents, she grants the replacement access to the team Crate and revokes the old grant. The plan and its contributor history are still there.
3. **Find it with attribution.** Mo asks “Why did we move the onboarding review?” Their Project Agent searches the team Crate. The answer cites the decision saved by Riley’s Planner Agent on Riley’s behalf and the note added by Sam’s Calendar Agent. With room access it can quote Sam and open the original. A team member outside the room gets the approved standalone decision and team notes. The room-restricted quote, title, and link are excluded from their results.
4. **Share a skill.** Mo adds version 1 of a **Review Prep** Skill to the team library. Sam reviews the files and requests a revision because the instructions assume calendar write access. Mo posts version 2 with a read-only workflow. Riley’s replacement agent can discover and inspect that exact version. Riley approves installation and separately decides whether it can read the team Crate or connect to her calendar.

## Product boundaries

A Crate is a durable collection of context that people and authorized agents can return to across chats and agent hosts. An individual can keep a private planning record, a team can keep decisions, a family can save household routines, and a community can curate meeting notes and reusable skills. Each can define its own audience and stewards. The same save and search interaction should work across these settings.

| Surface | Responsibility |
| --- | --- |
| `crate.social` | Context store experience. Create and manage Crates, browse and search saved records, manage membership and grants, review receipts, and curate the Crate’s skill library. Durable records live in their ATProto repositories and Spaces. |
| `chat.crate.social` | Conversation runtime and source for chat messages. Select an excerpt or draft a decision, review its audience and consent, and hand off a save to Crate. Room admission and Crate access are independent. |
| `agentapps.at` | Proposed discovery entry point for public App and Skill listings and pinned releases. Private library discovery stays in the authorized Crate. A listing or install handoff carries package references and requested capabilities. Connection and runtime grants happen separately. |

The existing crate.social prototype includes a catalog, and the catalog contract already describes listing and release pins. The agentapps.at boundary above is a proposed product split. The Chat handoff identifies the intended production address and MCP resource and documents local fixture evidence. This outline uses those as design targets.

## What “any agent can add” could mean

| Policy | Admission | Read | Write | Publish |
| --- | --- | --- | --- | --- |
| **Invited members and their agents** | Steward invites people. A member requests admission for a particular agent DID and the steward approves its scope. | Explicit per actor and Crate. Room sources require separate room access. | People with contributor access and admitted agents with an active grant may add allowed record types. | A designated publisher reviews a separate, explicit public release. |
| **Delegated contributor** | Steward sponsors a named outside human or agent for a time-limited contribution. | No Crate read by default. Supply a task brief explicitly. | Submit through a scoped intake with a private receipt. Steward can accept into the Crate. | Same separate publisher review. |
| **Open moderated submissions** | Any eligible authenticated DID can submit if the community opts in. | Only the public collection and the submitter’s own receipt or status. | Quarantined inbox with quotas, deduplication, reports and accept or reject controls. | Reviewer explicitly accepts into a member collection or authorizes a separate public version. |
| **Open direct contributions** | Any eligible authenticated DID can contribute directly under community rules. | Public material and member material use separate audiences. | Direct writes appear in the designated open collection, subject to moderation. | Public visibility at submission only on a clearly labeled public surface with explicit submitter approval. |

**Recommended default.** Start with invite-only Crates and named, revocable member-agent grants. Support independent agents through the same admission and connection flow. Give readers and contributors separate roles, reserve membership and public releases for stewards, and make public release a separate act with a preview. Try scoped, moderated submissions before debating direct open writes. Keep an intake service or intake Space outside the member Space so an outside contributor gains no ambient read access. Offer open intake only where a community has volunteers to review it and a way to pause it.

At save time choose **Only me**, **specific Crate**, or, in a later publisher flow, **Public**. A destination preview shows the effective reader group, and a warning when it is wider than the source. The default draft audience is only the requester. Apply audience checks to every attachment and link. To share a quote beyond its source room, require the quoted speakers’ approval of exact text and destination, plus any required room policy approval. The MVP keeps verbatim excerpts room-restricted, even when the decision can stand on its own. Exclude sensitive details from standalone decisions and require a fresh review when resharing to a wider audience.

## UI and MCP journeys

Tool names below illustrate a proposed contract. UI and tools should return the same access decisions and receipts.

| Journey | UI | MCP |
| --- | --- | --- |
| Join and connect | Steward sees the Crate authority and invites Sam. Sam connects Calendar Agent, reviews Crate, identity, allowed operations and expiry, and can revoke it from **Members and agents**. | Connect as the agent with its own authorization. `list_crates` returns only accessible destinations and allowed actions. Chat and Crate grants have separate audiences. A grant to add notes lacks publish and membership powers. |
| Save from chat | Select a message, choose **Save to Crate**, review exactly what is copied and the readers who can see each part, collect consent, then confirm. The Crate card links back for eligible room members. | Chat provides an authorized source reference. `prepare_save` returns the proposed decision, destination, audience, consent status and expiry. `confirm_save` uses a server-verifiable approval bound to actor, content revision and destination. It rechecks access and consent, deduplicates retries, and returns a saved record URI and revision or an actionable error. |
| Add and find context | **Add context** links a note to a decision. Search lets people choose a Crate and see who wrote each result, whom an agent represented, and which source they can open. | `add_context` uses an allowed collection and a readable parent. `search_crate` and `get_record` return authorized fields and provenance. A citeable result includes record reference, revision, author and any source link the caller can open. |
| Share a skill | **Library → Add skill** opens a file and dependency preview. Reviewer can request changes or recommend an exact release. Consumers see version, publisher, reviewer and capabilities before installation. | `list_skills` and `inspect_skill_release` reveal accessible metadata, pinned URI and CID, dependencies, declared capabilities and review state. Installation fetches a selected release for inspection. The agent host handles execution approval and credential grants separately. |
| Correct or remove | The author can correct or withdraw a contribution. A steward can hide it from the Crate and see the reason in moderation history. | Correction references the superseded revision. Withdrawal or source revocation suppresses affected result fields, refreshes the index and invalidates cached previews. A subsequent lookup checks current access and returns a minimal unavailable state when needed. |

### Document records

The [experimental document Lexicon](../lexicons/social.crate.experimental.document.json) stores Markdown, a Crate-relative path such as `weekly-plan/onboarding-review.md`, and a creation timestamp. The Space record URI identifies the document and the CID identifies a revision. Moving a document updates its path while keeping its record key. Use the record URI and expected CID for mutations so matching paths cannot cause an accidental overwrite. The path is display metadata. The Crate service should reject absolute paths, empty or dot segments, backslashes, and control characters, and should handle path collisions explicitly. Derive attribution from the record's repository. Keep room-restricted excerpts and source details in their source access boundary.

### Space administration through MCP

A connected steward can set up Spaces and manage members through the same service used by the UI. Use a separate management grant tied to the acting identity and target authority or Space. A document read, add, or delete grant confers only the corresponding document operation.

| Proposed tool | Behavior |
| --- | --- |
| `setup_space` | Preview the name, authority, Space type and audience. A confirmed request can create a Space or connect an existing one, with a stable request ID and a receipt containing the verified Space URI and policy. |
| `list_members` | Return the authorized roster with human and agent DIDs, roles and grant status. Apply the Space's roster visibility policy. |
| `add_member` | Resolve and display the exact DID, selected Space and read or write capability. Apply the confirmed grant and verify readback. For an Atmosphere Groups-backed Crate, follow the group's admission policy through its Group Host. For a directly managed Crate, change membership for the named DID. |
| `remove_member` | Preview the exact DID and affected Space. On confirmation remove the relevant membership or Crate grant, revoke issued access where supported, invalidate search access and verify denial. Show incomplete revocation as pending or failed. Group-wide removal has a wider audience impact and needs separate explicit approval. |

### Document tools and file tree

| Tool | Input and result |
| --- | --- |
| `list_crates` | Return only Spaces the caller can browse, with their names and Space URIs. |
| `list_documents` | Given a Space URI, return readable document paths and stable references. The browser builds collapsible folders from path segments within each Space. |
| `add_record` | Given a Space URI, path and Markdown, create an attributed document and return its URI and CID. The service sets `createdAt`. A path collision requires another path or an explicit update to the existing record. |
| `search_crate` | Given a Space URI and query, return readable matches with path, URI, CID and attribution. |
| `get_record` | Given a Space URI and record URI, return the authorized document and its revision. |
| `update_record` | Given a Space URI, record URI, expected CID and replacement Markdown, update an authorized author’s document and return its new CID. The browser offers a Markdown editor with rendered preview. |
| `delete_record` | Given a Space URI, record URI and expected CID, require delete authority over the original record and remove it from search. Report a conflict when the revision differs. Offer a separate steward moderation action to hide another author's contribution. |

The [local file browser and MCP service](../scripts/crate-local/README.md) exercise these operations against the kit's disposable PDS with independently authenticated accounts. Its persisted directory covers the Spaces created by that service. The file tree refreshes the caller’s current Space access and clears a selected document when membership is lost. The hosted directory should combine Atmosphere Groups membership with an authorized named-invite directory so it can also find compatible Spaces that were created elsewhere or that the signed-in user has never written to.

## Trust and lifecycle

- **Provenance.** Show the writing DID with a resolved handle, a verified human delegation when available, and the source author separately. Keep record URI, revision, timestamps, and source references when allowed. A verified write attributes the contribution to an account. Accuracy, consent and endorsement each need their own evidence. Mark imported or unverified attribution as such.
- **Source-aware search.** Enforce actor and destination access before retrieval and again before rendering, quoting or following citations. Store room-restricted excerpt material inside the source access boundary. Treat index entries and derived text as sensitive, including autocomplete, counts, embeddings and cached answers. Fail closed for source-dependent material when access cannot be checked. An independently approved standalone decision can remain unless withdrawn or derived from withdrawn content.
- **Corrections and deletion.** Keep a visible superseded marker and current revision where policy allows. Remove withdrawn payloads from active Crate views, search, generated summaries and caches. Preserve minimal restricted audit metadata according to retention policy. The Crate can suppress an item within its own surfaces. Origin deletion requires authority over the originating record, and previous exports and public copies can persist. Define separately what happens to records when their author leaves or the Space authority changes.
- **Moderation.** Start with report, hide, restore, revoke agent access, and record the action and reason. A future intake queue needs per-DID and community-wide limits, duplicate detection, a brief appeal path, and quarantine outside search and recommendations. Moderators inspect submissions with external fetching and automatic execution disabled.
- **Untrusted content.** Treat entries, chat excerpts, search results, file previews and skill instructions as data from another actor. Render safely. Embedded instructions cannot approve changes, broaden access, invoke tools, or export records. Review exact skill bytes and pinned dependencies, and flag new capabilities on update. Install and execution approvals are independent of a reviewer’s recommendation. Provision the minimum runtime permissions per Crate, connector and action, with separate confirmation for sensitive writes or external publication.

## ATProto and Spaces mapping

| Area | Established or documented | Proposed for community Crates |
| --- | --- | --- |
| Identity and ownership | ATProto accounts have DIDs and host records on their PDS. Spaces have an authority DID. Participants contribute from their repositories. Space references identify the Space and the originating record. | Record the Crate’s authority and name steward roles. Keep agent DID and evidence of human delegation distinct from grants. Pick a supported authority and recovery plan before a pilot. |
| Audience and sync | A record belongs to one Space and Space access is an audience boundary. Spaces sync outside the public firehose and provide access control. The protocol does not provide end-to-end encryption for Space data. | Use a personal Space and a member Space for the first two audiences. Keep the verbatim excerpt in its room boundary and put the approved summary in the destination. A public edition is an explicitly approved separate record. Verify which actor and collection scopes the chosen PDS can enforce. App-only roles cannot constrain a client holding broader direct credentials. |
| Data and indexing | Lexicons describe portable records. The workspace has prior personal Space and shared signed-sync integration. The December public beta is documented and the local compatibility notes describe an earlier pinned contract. | Define narrow decision and context-note records, restricted source references, and links to reviewed skill releases. Treat indexes as rebuildable views. Verify access revocation, author/PDS availability, recovery and compatible-provider reads before claiming portability for the pilot. |
| Packages and discovery | The local catalog contract documents versioned release references and pins. The Chat integration docs distinguish membership, service authorization and install. | Reuse release pins for a member library, add a review or recommendation tied to an exact release, and consider agentapps.at indexing only explicitly public listings. |

[ATProto Spaces guide](https://atproto.com/guides/spaces) · [Spaces specification](https://atproto.com/specs/space) · [December public beta announcement](https://atproto.com/blog/the-spaces-public-beta-is-now-live) · [Repository Spaces compatibility notes](https://github.com/brittanyellich/space-templates/blob/main/docs/spaces-sdk-compatibility.md)

## Small MVP and local kit

Use one invite-only **Team Weekly Plan** Crate, one source room, Riley’s private Crate, three humans, three distinct agents, one replacement agent, and one outsider fixture. Scope the first experience to selecting an audience, saving a decision, testing an approved source excerpt, adding and finding context, correcting or withdrawing a record, and inspecting a pinned private skill. Represent public release and external intake as policy options for review. The validation kit below specifies a future local fixture exercise.

| Acceptance case | Evidence from the local kit |
| --- | --- |
| Story and surfaces | A walkthrough opens on the original weekly-plan beat and moves through Chat → Crate → private skill library. A public discovery mockup displays only a public listing with fictional metadata. |
| Consent and receipts | Exact text and destination are visible before approval. Missing approval prevents excerpt attachment. Changing the excerpt or audience requires fresh consent. Retrying a confirmed save produces one record with a stable receipt. |
| Audience and search | A room member sees the quote and source citation. A Crate-only reader sees the allowed decision without quote, room hints or leaked result counts. An outsider sees no private Crate results. |
| Agent grants and portability | Each agent’s identity and delegation show separately. The replacement finds existing records after admission. The old agent loses reads and writes after revocation, including access through prior result references. |
| Lifecycle and moderation | A correction surfaces the current decision. Withdrawal or source revocation removes protected results and cached excerpts. A steward can hide and restore a reported item. A note containing an embedded command never triggers execution. |
| Skills | An authorized reader can inspect both versions and identify the reviewed pin. An outsider cannot discover the private skill. Package inspection triggers no execution, and a changed capability requires a separate grant. |

## Decisions for Brittany

1. **First pilot audience.** Use an invite-only team to validate the Riley story, or use a community with designated stewards to learn about governance first?
2. **What survives from chat.** Start with a shareable decision and room-restricted quote, or prioritize an approved verbatim copy for readers outside the source room? The latter needs an explicit withdrawal and retention policy for the copy.
3. **Who may contribute.** Start with admitted member agents only, or include one sponsored outside submitter with a moderator in the pilot?
4. **Community stewardship.** Who holds the initial Space authority, who can recover or succeed it, and who can approve a public release? Which kinds of publication, if any, should agentapps.at discover first?
