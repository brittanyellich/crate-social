import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { JoseKey, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { publicFetch } from './public-network.mjs';

const flowTtl = 10 * 60_000;
const sessionTtl = 30 * 24 * 60 * 60_000;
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

export function hostedClientMetadata(origin, scope, extraRedirects = []) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin || url.port) {
    throw new Error('Crate OAuth requires a configured HTTPS origin without a port');
  }
  if (!scope.split(' ').includes('atproto')) throw new Error('The atproto scope is required');
  return {
    client_id: origin + '/oauth/client-metadata.json',
    client_name: 'Crate',
    client_uri: origin,
    redirect_uris: [origin + '/oauth/callback', ...extraRedirects.map(path => origin + path)],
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

export async function createBrowserOAuth({ origin, scope, loginScope = scope, keys, storage, groupCreation, ownerActions, extraRedirects = [] }) {
  const metadata = hostedClientMetadata(origin, scope, [
    ...(groupCreation ? ['/oauth/group-callback'] : []), ...(ownerActions ? ['/oauth/owner-callback'] : []), ...extraRedirects,
  ]);
  if (!Array.isArray(keys) || !keys.length || keys.some(key => key.kty !== 'EC' || key.crv !== 'P-256' || !key.d)) {
    throw new Error('Configure at least one private P-256 OAuth signing key');
  }
  const keyset = await Promise.all(keys.map(key => JoseKey.fromJWK(key)));
  const client = stores => new NodeOAuthClient({
    clientMetadata: metadata, keyset, ...stores, fetch: publicFetch, requestLock: requestLocalLock,
  });
  return browserOAuthRoutes({ origin, metadata, loginScope, storage, client, groupCreation, ownerActions });
}

// The client factory is injectable so the same routes can run a real SDK flow
// against an HTTP loopback issuer in acceptance. Hosted setup uses HTTPS only.
export function browserOAuthRoutes({ origin, metadata, loginScope = metadata.scope, storage, client, groupCreation, ownerActions }) {
  const app = Router();
  const secure = new URL(origin).protocol === 'https:';
  const flowCookie = secure ? '__Host-crate_oauth' : 'crate_oauth_fixture';
  const sessionCookie = secure ? '__Host-crate_sid' : 'crate_sid_fixture';
  const groupFlowCookie = secure ? '__Host-crate_group' : 'crate_group_fixture';
  const ownerFlowCookie = secure ? '__Host-crate_owner' : 'crate_owner_fixture';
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
      if (req.headers['sec-fetch-mode'] === 'navigate') return res.redirect(303, '/app/?signin=handle');
      return res.status(400).json({ error: 'Enter an ATProto handle or DID.' });
    }
    await storage.prune();
    const previous = readCookie(req, flowCookie);
    if (previous) await storage.clear(previous);
    const flow = token();
    try {
      const oauth = forPartition(flow, Date.now() + flowTtl);
      const authorization = await oauth.authorize(input, { scope: loginScope, signal: AbortSignal.timeout(15_000) });
      res.cookie(flowCookie, flow, { ...options, maxAge: flowTtl }).redirect(303, authorization.href);
    } catch {
      await storage.clear(flow);
      if (req.headers['sec-fetch-mode'] === 'navigate') return res.redirect(303, '/app/?signin=unreachable');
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

  // A group admin signs Crate in as the group just long enough to create a
  // community crate. The group session is revoked as soon as that is done.
  const escape = text => String(text).replace(/[<&>"]/g, c => '&#' + c.charCodeAt(0) + ';');
    const failed = (res, message, code) => res.status(400).type('html').send(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Crate</title><link rel="stylesheet" href="/app/crate.css"></head><body><main class="notice">' +
      '<h1>That didn’t work</h1><p>' + escape(message) + '</p>' +
      (code ? '<p class="notice-code">Reason: <code>' + escape(code) + '</code></p>' : '') +
      '<p><a href="/app/">Back to Crate</a></p></main></body></html>');

  if (groupCreation) {
    app.post('/oauth/group-login', async (req, res) => {
      if (req.headers.origin !== origin) return res.sendStatus(403);
      const actor = await viewer(req).catch(() => undefined);
      if (!actor) return failed(res, 'Sign in to Crate first.');
      const group = typeof req.body?.group === 'string' ? req.body.group.trim().replace(/^@/, '') : '';
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (group.length > 512 || !identifierPattern.test(group)) return failed(res, 'Enter the community’s handle or DID.');
      if (!name || name.length > 120) return failed(res, 'Name the crate (up to 120 characters).');
      const flow = token();
      try {
        await storage.scoped(flow, 'pending', Date.now() + flowTtl).set('current', { viewerDid: actor.did, name });
        const oauth = forPartition(flow, Date.now() + flowTtl);
        const authorization = await oauth.authorize(group, {
          scope: groupCreation.scope, redirect_uri: origin + '/oauth/group-callback', signal: AbortSignal.timeout(15_000),
        });
        res.cookie(groupFlowCookie, flow, { ...options, maxAge: flowTtl }).redirect(303, authorization.href);
      } catch (error) {
        console.error('Group sign-in failed to start:', error?.name, error?.message);
        await storage.clear(flow);
        return failed(res, 'Could not reach that community’s host.');
      }
    });

    app.get('/oauth/group-callback', async (req, res) => {
      const flow = readCookie(req, groupFlowCookie);
      res.clearCookie(groupFlowCookie, options);
      if (!flow) return failed(res, 'Start creating the crate in this browser and try again.');
      let session;
      let step = 'start';
      try {
        const actor = await viewer(req).catch(() => undefined);
        const pending = await storage.scoped(flow, 'pending', 0).get('current');
        if (!actor || pending?.viewerDid !== actor.did) return failed(res, 'Sign in to Crate as the same account and try again.');
        const oauth = forPartition(flow, Date.now() + flowTtl);
        step = 'token-exchange';
        ({ session } = await oauth.callback(new URL(req.originalUrl, origin).searchParams, { redirect_uri: origin + '/oauth/group-callback' }));
        step = 'granted-scope';
        const info = await session.getTokenInfo(false);
        step = 'create';
        const space = await groupCreation.create({ viewer: actor, session, grantedScope: info.scope ?? '', name: pending.name });
        return res.redirect(303, '/app/?crate=' + encodeURIComponent(space));
      } catch (error) {
        const code = [error?.step ?? step, error?.error ?? error?.name, error?.status].filter(Boolean).join(':');
        console.error('Community crate creation failed:', code, error?.message);
        return failed(res, error?.userMessage ?? 'The community crate could not be created. Please try again.', code);
      } finally {
        await session?.signOut().catch(() => {});
        await storage.clear(flow);
      }
    });
  }

  // The owner approves each management action (create, invite, revoke,
  // members) on their own PDS; the session ends as soon as it is done.
  if (ownerActions) {
    app.post('/oauth/owner-action', async (req, res) => {
      if (req.headers.origin !== origin) return res.sendStatus(403);
      const actor = await viewer(req).catch(() => undefined);
      if (!actor) return failed(res, 'Sign in to Crate first.');
      let request;
      try {
        request = await ownerActions.prepare(actor, req.body ?? {});
      } catch (error) {
        return failed(res, error?.userMessage ?? 'That request was not valid.', error?.step);
      }
      const flow = token();
      try {
        await storage.scoped(flow, 'pending', Date.now() + flowTtl).set('current', { viewerDid: actor.did, request });
        const oauth = forPartition(flow, Date.now() + flowTtl);
        const authorization = await oauth.authorize(actor.did, {
          scope: ownerActions.scope, redirect_uri: origin + '/oauth/owner-callback', signal: AbortSignal.timeout(15_000),
        });
        res.cookie(ownerFlowCookie, flow, { ...options, maxAge: flowTtl }).redirect(303, authorization.href);
      } catch (error) {
        console.error('Owner approval failed to start:', error?.name, error?.message);
        await storage.clear(flow);
        return failed(res, 'Could not reach your account’s server.', 'authorize');
      }
    });

    app.get('/oauth/owner-callback', async (req, res) => {
      const flow = readCookie(req, ownerFlowCookie);
      res.clearCookie(ownerFlowCookie, options);
      if (!flow) return failed(res, 'Start again from Crate in this browser.');
      let session;
      let step = 'start';
      try {
        const actor = await viewer(req).catch(() => undefined);
        const pending = await storage.scoped(flow, 'pending', 0).get('current');
        if (!actor || pending?.viewerDid !== actor.did) return failed(res, 'Sign in to Crate as the same account and try again.');
        step = 'token-exchange';
        const oauth = forPartition(flow, Date.now() + flowTtl);
        ({ session } = await oauth.callback(new URL(req.originalUrl, origin).searchParams, { redirect_uri: origin + '/oauth/owner-callback' }));
        if (session.did !== actor.did) throw Object.assign(new Error('subject mismatch'), { step: 'subject' });
        step = pending.request.action;
        return res.redirect(303, await ownerActions.run({ viewer: actor, session, request: pending.request }));
      } catch (error) {
        const code = [error?.step ?? step, error?.error ?? error?.name, error?.status].filter(Boolean).join(':');
        console.error('Owner action failed:', code, error?.message);
        return failed(res, error?.userMessage ?? 'That change could not be made. Please try again.', code);
      } finally {
        await session?.signOut().catch(() => {});
        await storage.clear(flow);
      }
    });
  }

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

  return { router: app, viewer, partition: forPartition, failed };
}
