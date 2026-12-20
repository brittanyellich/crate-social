import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import { requireVaultReader } from './vault-reader-flag.mjs';

export const vaultReassemblePath = '/app/vault-reassemble.js';

// Serves the render-only reassembler's own bytes (never imported here) to
// viewers the vault reader is enabled for; everyone else gets a 404. Any other
// /app/vault-* path is refused outright, so no static handler can serve one.
export async function vaultReaderRoutes({ viewerOf, env = process.env }) {
  const source = await readFile(new URL('./vault-reassemble.mjs', import.meta.url));
  const router = Router({ caseSensitive: true, strict: true });
  router.get(vaultReassemblePath, requireVaultReader(viewerOf, env), (_req, res) => {
    res.status(200).set({
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': String(source.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(source);
  });
  router.use((req, res, next) => isVaultPath(req.path) ? res.sendStatus(404) : next());
  return router;
}

export function isVaultPath(path) {
  let decoded = path;
  try {
    for (let i = 0; i < 3 && decoded !== decodeURIComponent(decoded); i++) decoded = decodeURIComponent(decoded);
  } catch {
    return /^\/app\//i.test(path);
  }
  const lower = decoded.toLowerCase().replaceAll('\\', '/');
  return lower.startsWith('/app/') && lower.split('/').some(part => part.startsWith('vault-'));
}
