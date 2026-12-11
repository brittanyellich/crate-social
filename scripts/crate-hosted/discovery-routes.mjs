import { Router } from 'express';

export function discoveryRoutes({ viewer, discovery }) {
  const router = Router();
  router.get('/api/crates', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = await viewer(req);
      if (!actor) return res.status(401).json({ error: 'Sign in to see your Crates.' });
      return res.json(await discovery.list(actor));
    } catch {
      return res.status(503).json({ error: 'Crate discovery is temporarily unavailable.' });
    }
  });
  return router;
}
