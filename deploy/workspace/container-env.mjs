// The container's environment. With CRATE_INDEX_ENABLED unset or anything but
// "true" it is exactly the pre-index environment. With the flag on but no key,
// the index stays off (fail closed) and the reason is logged.
export function containerEnv(env, { vault, index }, log = console.error) {
  const out = {
    CRATE_OAUTH_VAULT_URL: vault,
    CRATE_HOSTED_CONFIG_JSON: env.CRATE_HOSTED_CONFIG_JSON,
    CRATE_OAUTH_STORAGE_KEY: env.CRATE_OAUTH_STORAGE_KEY,
    CRATE_OAUTH_SIGNING_KEYS: env.CRATE_OAUTH_SIGNING_KEYS,
  };
  if (env.CRATE_INDEX_ENABLED !== 'true') return out;
  if (!env.CRATE_INDEX_KEY || !env.CRATE_INDEX) {
    log('Crate index disabled: CRATE_INDEX_ENABLED is on but CRATE_INDEX_KEY or the CRATE_INDEX binding is missing.');
    return out;
  }
  return { ...out, CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: env.CRATE_INDEX_KEY, CRATE_INDEX_URL: index };
}
