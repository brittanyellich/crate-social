// The vault reader is off unless CRATE_VAULT_READER is exactly "1" or "true"
// and the viewer's DID is listed in CRATE_VAULT_READER_OWNERS (comma-separated
// did:plc or did:web identifiers; anything else is ignored). Fails closed.
const didPattern = /^(?:did:plc:[a-z2-7]{24}|did:web:[a-zA-Z0-9.%-]+(?::[a-zA-Z0-9.%-]+)*)$/;

export function vaultReaderOwners(value) {
  if (typeof value !== 'string') return new Set();
  return new Set(value.split(',').map(entry => entry.trim()).filter(entry => didPattern.test(entry)));
}

export function vaultReaderFlagOn(env = process.env) {
  return env.CRATE_VAULT_READER === '1' || env.CRATE_VAULT_READER === 'true';
}

export function vaultReaderEnabledFor(did, env = process.env) {
  if (!vaultReaderFlagOn(env) || typeof did !== 'string') return false;
  return vaultReaderOwners(env.CRATE_VAULT_READER_OWNERS).has(did);
}

// For future vault routes: answers 404 (as if the route did not exist) unless
// the reader is enabled for the signed-in viewer.
export function requireVaultReader(viewerOf, env = process.env) {
  return async (req, res, next) => {
    try {
      if (!vaultReaderFlagOn(env)) return res.sendStatus(404);
      const viewer = await viewerOf(req);
      if (!vaultReaderEnabledFor(viewer?.did, env)) return res.sendStatus(404);
      req.vaultReaderViewer = viewer;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
