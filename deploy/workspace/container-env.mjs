// The container's environment. With CRATE_INDEX_ENABLED unset or anything but
// "true" it is exactly the pre-index environment. With the flag on but no key,
// the index stays off (fail closed) and the reason is logged. The vault reader
// flag works the same way (vaultReaderEnv below).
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
// CRATE_VAULT_READER is exactly "1" or "true" and the owners are set. Otherwise
// neither is passed and the reader stays off; the log names no owner.
function vaultReaderEnv(env, log) {
  if (env.CRATE_VAULT_READER !== '1' && env.CRATE_VAULT_READER !== 'true') return {};
  const owners = env.CRATE_VAULT_READER_OWNERS;
  if (typeof owners !== 'string' || !owners.split(',').some(entry => entry.trim())) {
    log('Vault reader disabled: CRATE_VAULT_READER is on but CRATE_VAULT_READER_OWNERS is missing or empty.');
    return {};
  }
  return { CRATE_VAULT_READER: env.CRATE_VAULT_READER, CRATE_VAULT_READER_OWNERS: owners };
}
