import { vaultReaderEnabledFor } from './vault-reader-flag.mjs';

// GET /api/session. Production passes the OAuth session lookup as viewerOf.
export function sessionRoute({ viewerOf, profileOf, agentOf, canCreateCommunity, indexedSearch, env = process.env }) {
  return async (req, res) => {
    const viewer = await viewerOf(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    return res.json({ did: viewer.did, handle: viewer.handle, ...(await profileOf(viewer.did)), ...(await agentOf(viewer.did)), canCreateCommunity, ...(indexedSearch && { indexedSearch: true }), features: { vaultReader: vaultReaderEnabledFor(viewer.did, env) } });
  };
}
