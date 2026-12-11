import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { JoseKey, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { publicFetch } from './public-network.mjs';

const flowTtl = 10 * 60_000;
const sessionTtl = 7 * 24 * 60 * 60_000;
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
const identifierPattern = /^(?:did:[a-z0-9]+:[A-Za-z0-9.:%_-]+|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*)$/i;

function readCookie(req, name) {
  const prefix = name + '=';
  const id = (req.headers.cookie ?? '').split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
  return /^[\w-]{43}$/.test(id ?? '') ? id : undefined;
}

function token() {
  return randomBytes(32).toString('base64url');
}

export function hostedClientMetadata(origin, scope) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin || url.port) {
    throw new Error('Crate OAuth requires a configured HTTPS origin without a port');
  }
  if (!scope.split(' ').includes('atproto')) throw new Error('The atproto scope is required');
  return {
    client_id: origin + '/oauth/client-metadata.json',
    client_name: 'Crate',
    client_uri: origin,
    redirect_uris: [origin + '/oauth/callback'],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope,
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'ES256',
    dpop_bound_access_tokens: true,
    jwks_uri: origin + '/oauth/jwks.json',
  };
}

export async function createBrowserOAuth({ origin, scope, keys, storage }) {
  const metadata = hostedClientMetadata(origin, scope);
  if (!Array.isArray(keys) || !keys.length || keys.some(key => key.kty !== 'EC' || key.crv !== 'P-256' || !key.d)) {
    throw new Error('Configure at least one private P-256 OAuth signing key');
  }
  const keyset = await Promise.all(keys.map(key => JoseKey.fromJWK(key)));
  const client = stores => new NodeOAuthClient({
    clientMetadata: metadata, keyset, ...stores, fetch: publicFetch, requestLock: requestLocalLock,
  });
  return browserOAuthRoutes({ origin, metadata, storage, client });
}

// The client factory is injectable so the same routes can run a real SDK flow
// against an HTTP loopback issuer in acceptance. Hosted setup uses HTTPS only.
export function browserOAuthRoutes({ origin, metadata, storage, client }) {
  const app = Router();
  const secure = new URL(origin).protocol === 'https:';
  const flowCookie = secure ? '__Host-crate_oauth' : 'crate_oauth_fixture';
  const sessionCookie = secure ? '__Host-crate_sid' : 'crate_sid_fixture';
  const options = { ...cookieOptions, secure };

  function forPartition(id, expiresAt) {
    return client({
      stateStore: storage.scoped(id, 'state', Date.now() + flowTtl),
      sessionStore: storage.scoped(id, 'session', expiresAt),
    });
  }

  async function viewer(req) {
    const id = readCookie(req, sessionCookie);
    if (!id) return undefined;
    const identity = await storage.scoped(id, 'viewer', 0).get('current');
    if (!identity) return undefined;
    const oauth = forPartition(id, identity.expiresAt);
    const session = await oauth.restore(identity.did);
    if (session.did !== identity.did) throw new Error('Unexpected OAuth subject');
    return { did: identity.did, handle: identity.handle, session };
  }

  app.use('/oauth', (_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.get('/oauth/client-metadata.json', (_req, res) => res.json(metadata));
  app.get('/oauth/jwks.json', (_req, res) => res.json(forPartition('public', 0).jwks));
  app.post('/oauth/login', async (req, res) => {
    if (req.headers.origin !== origin) return res.sendStatus(403);
    const input = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().replace(/^@/, '') : '';
    if (input.length > 512 || !identifierPattern.test(input)) {
      return res.status(400).json({ error: 'Enter an ATProto handle or DID.' });
    }
    await storage.prune();
    const previous = readCookie(req, flowCookie);
    if (previous) await storage.clear(previous);
    const flow = token();
    try {
      const oauth = forPartition(flow, Date.now() + flowTtl);
      const authorization = await oauth.authorize(input, { scope: metadata.scope, signal: AbortSignal.timeout(15_000) });
      res.cookie(flowCookie, flow, { ...options, maxAge: flowTtl }).redirect(303, authorization.href);
    } catch {
      await storage.clear(flow);
      return res.status(502).json({ error: 'Could not start ATProto sign-in.' });
    }
  });

  app.get('/oauth/callback', async (req, res) => {
    const flow = readCookie(req, flowCookie);
    res.clearCookie(flowCookie, options);
    if (!flow) return res.status(400).send('Open sign-in in this browser and try again.');
    const expiresAt = Date.now() + sessionTtl;
    const id = token();
    try {
      const oauth = forPartition(flow, expiresAt);
      const params = new URL(req.originalUrl, origin).searchParams;
      const { session } = await oauth.callback(params);
      const saved = await storage.scoped(flow, 'session', expiresAt).get(session.did);
      if (!saved) throw new Error('Missing OAuth session');
      await storage.scoped(id, 'session', expiresAt).set(session.did, saved);
      const resolved = await oauth.identityResolver.resolve(session.did, { signal: AbortSignal.timeout(5_000) })
        .catch(() => undefined);
      const handle = resolved?.did === session.did && resolved.handle !== 'handle.invalid'
        ? resolved.handle : session.did;
      await storage.scoped(id, 'viewer', expiresAt).set('current', { did: session.did, handle, expiresAt });
      const previous = readCookie(req, sessionCookie);
      if (previous) await storage.clear(previous);
      res.cookie(sessionCookie, id, { ...options, maxAge: sessionTtl }).redirect(303, '/app/');
    } catch (error) {
      console.error('OAuth callback failed:', error?.name, error?.message, error?.cause?.message ?? '');
      await storage.clear(id);
      return res.status(400).send('ATProto sign-in could not be completed. Please try again.');
    } finally {
      await storage.clear(flow);
    }
  });

  app.post('/oauth/logout', async (req, res) => {
    if (req.headers.origin !== origin) return res.sendStatus(403);
    const id = readCookie(req, sessionCookie);
    res.clearCookie(sessionCookie, options);
    if (id) {
      try {
        const identity = await storage.scoped(id, 'viewer', 0).get('current');
        if (identity) await forPartition(id, identity.expiresAt).revoke(identity.did);
      } catch {
        // Local sign-out still completes if the issuer cannot revoke its grant.
      } finally {
        await storage.clear(id);
      }
    }
    res.sendStatus(204);
  });

  return { router: app, viewer };
}
