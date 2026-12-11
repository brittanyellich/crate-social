import { Router, json, urlencoded } from 'express';
import { createBrowserOAuth } from './browser-oauth.mjs';
import { communityCreation, communityRegistry } from './community.mjs';
import { clientScope, createDiscovery, discoveryScope, groupCreationScope } from './discovery.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';
import { createHostedWorkspace, WorkspaceError } from './workspace.mjs';

export async function createHostedCrateRouter({ origin, keys, storage, entries, groupHosts }) {
  const registry = communityRegistry(storage);
  const discovery = createDiscovery({ entries, groupHosts, registry: registry.list });
  const oauth = await createBrowserOAuth({
    origin, keys, storage,
    scope: clientScope(groupHosts),
    loginScope: discoveryScope(groupHosts),
    groupCreation: groupHosts.length
      ? { scope: groupCreationScope, create: communityCreation({ discovery, registry }) }
      : undefined,
  });
  const router = Router();
  router.use('/oauth', urlencoded({ extended: false, limit: '4kb' }));
  router.use(oauth.router);
  router.use(discoveryRoutes({ viewer: oauth.viewer, discovery }));
  const workspace = createHostedWorkspace({ discovery });
  router.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/api/session', async (req, res) => {
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    return res.json({ did: viewer.did, handle: viewer.handle, canCreateCommunity: groupHosts.length > 0 });
  });
  router.post('/api/operations/:name', json({ limit: '8kb' }), async (req, res) => {
    if (req.headers.origin !== origin) return res.sendStatus(403);
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    try {
      return res.json(await workspace.run(viewer, req.params.name, req.body ?? {}));
    } catch (error) {
      if (error instanceof WorkspaceError) return res.status(error.status).json({ error: error.message });
      if (['RecordNotFound', 'RepoNotFound'].includes(error.error)) {
        return res.status(404).json({ error: 'Document unavailable.' });
      }
      return res.status(503).json({ error: 'Crate access is temporarily unavailable.' });
    }
  });
  return router;
}
