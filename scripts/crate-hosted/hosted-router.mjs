import { Router, urlencoded } from 'express';
import { createBrowserOAuth } from './browser-oauth.mjs';
import { createDiscovery, discoveryScope } from './discovery.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';

export async function createHostedCrateRouter({ origin, keys, storage, entries, groupHosts }) {
  const discovery = createDiscovery({ entries, groupHosts });
  const oauth = await createBrowserOAuth({ origin, scope: discoveryScope(groupHosts), keys, storage });
  const router = Router();
  router.use('/oauth', urlencoded({ extended: false, limit: '4kb' }));
  router.use(oauth.router);
  router.use(discoveryRoutes({ viewer: oauth.viewer, discovery }));
  return router;
}
