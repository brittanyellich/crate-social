// The container's environment. With CRATE_INDEX_ENABLED unset or anything but
// "true" it is exactly the pre-index environment. With the flag on but no key,
// the index stays off (fail closed) and the reason is logged. The vault reader
// flag works the same way (vaultReaderEnv below).
import { vaultReaderFlagOn, vaultReaderOwners } from '../../scripts/crate-hosted/vault-reader-flag.mjs';
import { migrationAuthors, migrationExclusions, migrationInvalidMarker, migrationRichBlocks } from '../../scripts/crate-hosted/migration-config.mjs';

export function containerEnv(env, { vault, index }, log = console.error) {
  const out = {
    CRATE_OAUTH_VAULT_URL: vault,
    CRATE_HOSTED_CONFIG_JSON: env.CRATE_HOSTED_CONFIG_JSON,
    CRATE_OAUTH_STORAGE_KEY: env.CRATE_OAUTH_STORAGE_KEY,
    CRATE_OAUTH_SIGNING_KEYS: env.CRATE_OAUTH_SIGNING_KEYS,
  };
  const reader = vaultReaderEnv(env, log);
  if (env.CRATE_INDEX_ENABLED !== 'true') return { ...out, ...reader };
  if (!env.CRATE_INDEX_KEY || !env.CRATE_INDEX) {
    log('Crate index disabled: CRATE_INDEX_ENABLED is on but CRATE_INDEX_KEY or the CRATE_INDEX binding is missing.');
    return { ...out, ...reader };
  }
  return { ...out, ...reader, CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: env.CRATE_INDEX_KEY, CRATE_INDEX_URL: index };
}

// The vault reader flag and its owner list reach the container only when
// CRATE_VAULT_READER is exactly "1" or "true" and every owner entry is a DID
// (the container's own vaultReaderOwners() check; a handle or junk anywhere
// fails the whole list). Otherwise neither is passed and the reader stays off.
// The log line gives the reason only, never the value.
function vaultReaderEnv(env, log) {
  if (!vaultReaderFlagOn(env)) return {};
  const value = env.CRATE_VAULT_READER_OWNERS;
  const entries = typeof value === 'string' ? value.split(',').map(entry => entry.trim()).filter(Boolean) : [];
  const owners = vaultReaderOwners(value);
  if (!entries.length) {
    log('Vault reader disabled: CRATE_VAULT_READER is on but CRATE_VAULT_READER_OWNERS is missing or empty.');
    return {};
  }
  if (entries.some(entry => !owners.has(entry))) {
    log('Vault reader disabled: CRATE_VAULT_READER_OWNERS has an entry that is not a DID.');
    return {};
  }
  return { CRATE_VAULT_READER: env.CRATE_VAULT_READER, CRATE_VAULT_READER_OWNERS: [...owners].join(','), ...migrationEnv(env, log) };
}

// The migration preview's private lists (migration-config.mjs) reach the
// container only with the vault reader on. A list with any bad entry is
// replaced whole by the fixed invalid marker, so the container reports it as
// invalid rather than unset; the log gives the reason, never a value.
function migrationEnv(env, log) {
  const out = {};
  for (const [name, parse] of [['CRATE_MIGRATION_AUTHORS', migrationAuthors], ['CRATE_MIGRATION_EXCLUDED_CRATES', migrationExclusions]]) {
    const { list, valid } = parse(env[name]);
    if (!valid) {
      out[name] = migrationInvalidMarker;
      log('Migration preview: ' + name + ' has an invalid entry, so the whole list is marked invalid.');
    }
    else if (list.length) out[name] = list.join(',');
  }
  if (migrationRichBlocks(env.CRATE_MIGRATION_RICH_BLOCKS)) out.CRATE_MIGRATION_RICH_BLOCKS = 'true';
  return out;
}
