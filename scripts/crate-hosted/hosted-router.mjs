import { Router, json, urlencoded } from 'express';
import { createBrowserOAuth } from './browser-oauth.mjs';
import { createDiscovery, discoveryScope } from './discovery.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';
import { createReadOnlyWorkspace, WorkspaceError } from './workspace.mjs';

export async function createHostedCrateRouter({ origin, keys, storage, entries, groupHosts }) {
  const discovery = createDiscovery({ entries, groupHosts });
  const oauth = await createBrowserOAuth({ origin, scope: discoveryScope(groupHosts), keys, storage });
  const router = Router();
  router.use('/oauth', urlencoded({ extended: false, limit: '4kb' }));
  router.use(oauth.router);
  router.use(discoveryRoutes({ viewer: oauth.viewer, discovery }));
  const workspace = createReadOnlyWorkspace({ discovery });
  router.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/api/session', async (req, res) => {
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    return res.json({ did: viewer.did, handle: viewer.handle });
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
