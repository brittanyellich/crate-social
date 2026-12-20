# FieldNotes migration rehearsal

Existing Crates keep their Space type, OAuth permissions and editor. This
opt-in rehearsal uses one single-Space Crate JSON export at a time. From
the checkout, after installing scripts/crate-local dependencies, run

```sh
node scripts/crate-local/fieldnotes.mjs < /private/path/crate-snapshot.json
```

The default prints counts. To compare original Markdown and proposed block
text, add --private-plan and redirect to a new protected file (umask 077).
Open /app/fieldnotes.html and choose that file locally. The plan contains
unencrypted private documents. Keep it outside the checkout. The preview
shows text and authors, not a rich editor or authenticated authorship.

A vault uses ink.fieldnotes.vault with ink.fieldnotes.info at self. The
owner must authorize provisioning. The vault-target helper prepares a
distinct stable key per source and creates only a private member Space and
its name through an explicitly supplied owner transport. It never copies
members. If creation is interrupted, reconcile the existing Space first.

The converter proposes page and block records, with a separate source map
by URI and CID. The first top-level heading, when it opens the document,
becomes the page title (otherwise the path). Other headings, lists, task
checkboxes, quotes and rules become native blocks. Tables, and lists or
quotes holding anything else, stay as Markdown code blocks with the exact
source and a warning. Links that cannot become page or web links keep their
words with the target in brackets. A page link with an anchor (`doc.md#heading`
or `#heading`) points at that heading's block when the anchor matches one of
the target page's heading ids, worked out as the app does (GitHub-style slugs,
`-1`, `-2` for repeats, percent-decoded); an anchor naming the title links to
the page itself. Other anchors keep the target in brackets. Leading
YAML frontmatter (a `---` block whose lines are all blank, comments, `key:`
lines or indented or `- ` lines under a key; otherwise the page is plain
Markdown) is never run through a YAML engine. Finding the block uses only
anchored, linear line checks; values are parsed only when the block is at most
8 KB, and a larger block is kept as YAML. An `aliases` list of
plain or quoted strings becomes the page's aliases (up to 16 distinct ones,
each non-blank, well-formed Unicode with no control characters, at most 100
graphemes and 1000 UTF-8 bytes; others are dropped with "alias dropped"), and
anything else in it stays as a yaml code block with the warning "frontmatter
not converted". Review
formatting, anchors and
unresolved links. Other unsupported constructs may remain literal Markdown. Review changed sources
again before any copy. Do not replay drafts over live edits or infer access
from the set of past authors. Each writer must authenticate independently.

Keep the original documents authoritative until matching permissions,
revocation, revision checks and cross-client editing are verified. No live
page publishing, membership updates or dual writes are implemented here.

## Preview (M1)

The vault reader page (/app/vault) has a copy-only preview for allowlisted
owners. It reads the owner's writable crates through Crate's existing read
operations, runs the converter (`scripts/crate-local/fieldnotes-core.mjs`) in
the browser and shows counts: docs, clean conversions, pages, blocks, skips
and warnings. Pages and blocks match the copy's Review line: pages include
folder pages, and blocks include each "Originally by" line. It writes nothing, creates no vault or space, freezes nothing
and adds no OAuth scope. Document content never leaves the browser.

`classifyDocument` (`scripts/crate-hosted/vault-migrate-count.mjs`) is the
org-author rule the copy step will reuse. It checks each record's own author
(its repo) against the owner and `CRATE_MIGRATION_AUTHORS`, and fails closed.
`CRATE_MIGRATION_EXCLUDED_CRATES` lists crate space refs to leave out. Both
are optional secrets. One bad entry makes a whole list invalid; the container
then gets a fixed invalid marker instead of the value, so it reports the list
as invalid rather than unset. Invalid authors leave only the owner in-org.
`migrationReady` (the guard the copy step must pass) is false unless the
exclusion list is set, valid and non-empty and the author list is valid; the
preview then says copy is blocked.

`CRATE_MIGRATION_RICH_BLOCKS`, off unless exactly `true`, lets the converter
write the block kinds FieldNotes added at montoulieu/fieldnotes d44d6d5: a GFM
pipe table becomes a `table` block, a `[^label]: body` line (with the indented
or blank lines under it) a `footnoteDefinition` block, both holding their
Markdown exactly as written with no facets, and a one-paragraph quote whose
first line is `[!TYPE]` (fold and title optional) a `callout` keeping that
line. A table FieldNotes cannot lay out (over 64 columns, 1,000 rows or
10,000 cells, or a row longer than the header) is still a `table` block: its
text is the same Markdown FieldNotes then shows, and the kind keeps it a
table when edited. A table in a fence stays `code`. Front matter is unchanged
either way: `aliases` is read and anything else stays a `yaml` code block.
Off, the output is byte for byte what it was. The preview shows which state
is on and the blocks by kind.

## Folders

Crate stores folders only as path segments of docs. The copy run
(`scripts/crate-hosted/vault-migrate-run.mjs`) turns each folder that holds at
least one copied doc, and every folder above it, into a FieldNotes page with no
blocks, titled with the folder's last path segment. Its record key comes from
the crate's space ref + `#folder/` + the folder path, so it is stable and never
collides with a doc's key. Each doc page and folder page sits under its folder
through `parent`; top-level folders and root docs have none. Pages under one
parent, folders and docs together, are ordered by title (case-insensitive, then
exact title, then record key), with `pos` = `c` + three base-62 digits, the
converter's own positions, which sort as ASCII strings. Folder pages are written
before docs, shallowest first, and verified with the rest.

A folder whose docs are all skipped (hidden, or by an author outside the org)
gets no page, so no empty folder appears. The preview counts folder pages and
says so.

A doc whose path has an empty, `.` or `..` segment is skipped, not placed at
the top level, and counted under "Folder path with an empty, . or .. segment"
in the preview and "Skipped: bad folder path" in the run.

A crate copied before folder pages existed keeps its pages at the top level. A
rerun adds the folder pages but never moves an existing page, because the run
only creates records. Move those pages into their folders in the FieldNotes app.
Do not delete a page and rerun: a delete leaves a tombstone under the same
record key, which blocks the create.

Positions depend on the set of copied siblings. A rerun after docs were added
to or removed from a folder may report existing pages as mismatched, and does
not reorder them.
