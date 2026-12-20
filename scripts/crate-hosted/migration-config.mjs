// The FieldNotes migration preview's two private lists. Both are Cloudflare
// secrets passed through containerEnv (deploy/workspace/container-env.mjs),
// never in the repo, and served only to a vault reader owner's /app session
// (vault-routes.mjs):
//  - CRATE_MIGRATION_AUTHORS: approved in-org author DIDs (did:plc only).
//  - CRATE_MIGRATION_EXCLUDED_CRATES: crate space refs the migration skips.
// Comma-separated. Fails closed: one bad entry empties that whole list, so
// every non-owner document counts as skipped (authors) or no crate is excluded
// (exclusions; the preview writes nothing either way). Values are never logged.
const didPattern = /^did:plc:[a-z2-7]{24}$/;
const spacePattern = /^at:space\/did:plc:[a-z2-7]{24}\/social\.crate\.experimental\.documents\/[\w-]{1,128}$/;

function strictList(value, pattern) {
  if (value === undefined || value === null || value === '') return { list: [], valid: true };
  if (typeof value !== 'string') return { list: [], valid: false };
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (entries.some(entry => !pattern.test(entry))) return { list: [], valid: false };
  return { list: [...new Set(entries)], valid: true };
}

export const migrationAuthors = value => strictList(value, didPattern);
export const migrationExclusions = value => strictList(value, spacePattern);

export function migrationConfig(env = process.env) {
  const authors = migrationAuthors(env.CRATE_MIGRATION_AUTHORS);
  const excluded = migrationExclusions(env.CRATE_MIGRATION_EXCLUDED_CRATES);
  return { authors: authors.list, authorsValid: authors.valid, excludedCrates: excluded.list, exclusionsValid: excluded.valid };
}
