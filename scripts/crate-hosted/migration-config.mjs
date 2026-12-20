// The FieldNotes migration preview's two private lists. Both are Cloudflare
// secrets passed through containerEnv (deploy/workspace/container-env.mjs),
// never in the repo, and served only to a vault reader owner's /app session
// (vault-routes.mjs):
//  - CRATE_MIGRATION_AUTHORS: approved in-org author DIDs (did:plc only).
//  - CRATE_MIGRATION_EXCLUDED_CRATES: crate space refs the migration skips.
// Comma-separated. One bad entry makes the whole list invalid: containerEnv
// then passes migrationInvalidMarker in its place (never the value), so the
// container still knows it was set but bad. Invalid authors leave only the
// owner in-org; invalid, unset or empty exclusions block the copy
// (migrationReady). Values are never logged.
import { migrationReady } from './vault-migrate-count.mjs';
import { containerRevision } from './revision.mjs';

export { migrationReady };
// Fixed text, never derived from a value, and never a valid entry.
export const migrationInvalidMarker = '!invalid';
const didPattern = /^did:plc:[a-z2-7]{24}$/;
const spacePattern = /^at:space\/did:plc:[a-z2-7]{24}\/social\.crate\.experimental\.documents\/[\w-]{1,128}$/;

function strictList(value, pattern) {
  if (value === undefined || value === null || value === '') return { list: [], valid: true };
  if (typeof value !== 'string' || value === migrationInvalidMarker) return { list: [], valid: false };
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (entries.some(entry => !pattern.test(entry))) return { list: [], valid: false };
  return { list: [...new Set(entries)], valid: true };
}

export const migrationAuthors = value => strictList(value, didPattern);
export const migrationExclusions = value => strictList(value, spacePattern);

// CRATE_MIGRATION_RICH_BLOCKS: "true" lets the converter write FieldNotes'
// table, footnoteDefinition and typed callout blocks. Not a secret.
export const migrationRichBlocks = value => value === 'true';

// `converter` is the deploy's short commit (REVISION, revision.mjs), the
// build the browser loads the converter from; "local" when not deployed.
export function migrationConfig(env = process.env, converter = 'local') {
  const authors = migrationAuthors(env.CRATE_MIGRATION_AUTHORS);
  const excluded = migrationExclusions(env.CRATE_MIGRATION_EXCLUDED_CRATES);
  const config = { authors: authors.list, authorsValid: authors.valid, excludedCrates: excluded.list, exclusionsValid: excluded.valid };
  // Off unless exactly "true". Only present when on, so the served
  // configuration is unchanged while it is off.
  const rich = migrationRichBlocks(env.CRATE_MIGRATION_RICH_BLOCKS) ? { richBlocks: true } : {};
  return { ...config, ...rich, ready: migrationReady(config), converter: containerRevision(converter) };
}
