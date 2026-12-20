import { Router, json, urlencoded } from 'express';
import { createBrowserOAuth } from './browser-oauth.mjs';
import { communityCreation, communityRegistry } from './community.mjs';
import { actorGroups, clientScope, createDiscovery, discoveryScope, groupCreationScope } from './discovery.mjs';
import { agentBinding, agentFields, agentLister, agentVerifier } from './agents.mjs';
import { handleResolver } from './handles.mjs';
import { publicFetch } from './public-network.mjs';
import { crateControls } from './crate-controls.mjs';
import { hideStore, inviteAcceptance, inviteRequests, ownedStore, ownerActions, ownerScope, OwnerError } from './owned.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';
import { createHostedWorkspace, readSpace, reasonCode, WorkspaceError } from './workspace.mjs';
import { vaultStore, VaultError } from './vaults.mjs';
import { accessChangedHook, createCrateIndexer } from './crate-indexer.mjs';
import { capClientRegistrations, mcpRoutes } from './mcp.mjs';
import { vaultReaderEnabledFor } from './vault-reader-flag.mjs';

// How long a successful access check is reused for the same viewer and Space.
// A removal made outside this server (on the PDS or Group Host) takes effect
// within this window; removals made here take effect immediately.
export const accessCheckTtlMs = 30_000;

// Writes carry a whole document (up to 512 KB of Markdown, JSON-escaped);
// every other operation stays small.
const smallBody = json({ limit: '8kb' }), documentBody = json({ limit: '4mb' });
export const operationBody = (req, res, next) =>
  (['add_record', 'update_record'].includes(req.params.name) ? documentBody : smallBody)(req, res, next);

// The owner reviews one identity. Re-resolve the handle before consent
// and again after OAuth, without relying on the display cache.
export async function checkInviteRecipient(handles, handle, expected) {
  if (typeof handle !== 'string' || typeof expected !== 'string' || !expected ||
      await handles.didOf(handle, { fresh: true }) !== expected) {
    throw new OwnerError('recipient', 'The handle could not be verified against the reviewed account. Request a new link.');
  }
}

export async function createHostedCrateRouter({ origin, keys, storage, entries, groupHosts, index }) {
  const registry = communityRegistry(storage);
  const handles = handleResolver();
  const verifyAgent = agentVerifier({ handleOf: handles, profile: handles.profile });
  const agentOf = agentFields(verifyAgent);
  const store = ownedStore(storage);
  const vaults = vaultStore(storage);
  const discovery = createDiscovery({ entries, groupHosts, registry: async () => [...await registry.list(), ...await store.pendingEntries()], vaults: vaults.entries, checkTtlMs: accessCheckTtlMs });
  const isAgentOf = agentBinding(verifyAgent);
  const linkedAgents = agentLister({ verifyAgent });
  // Only when CRATE_INDEX_ENABLED is on with a valid key (crate-index.mjs).
  const indexer = index ? createCrateIndexer({ ...index, reader: readSpace }) : undefined;
  const actions = ownerActions({ store, isAgentOf, accessChanged: indexer ? accessChangedHook({ discovery, indexer }) : (space, did) => discovery.forget(space, did) });
  const invites = inviteAcceptance({ store });
  const requests = inviteRequests({ store, isAgentOf });
  const crateLink = (space, extra = '') => '/app/?crate=' + encodeURIComponent(space) + extra;
  const oauth = await createBrowserOAuth({
    origin, keys, storage,
    scope: [...new Set([...clientScope(groupHosts).split(' '), ...ownerScope.split(' ')])].join(' '),
    ownerActions: {
      scope: ownerScope,
      // Checked before the approval round-trip, so a bad request never asks the owner.
      async prepare(viewer, body) {
        const action = String(body.action ?? '');
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const space = typeof body.space === 'string' ? body.space : '';
        if (action === 'create') {
          if (!name || name.length > 120) throw new OwnerError('name', 'Name the crate (up to 120 characters).');
          if (!['private', 'invite'].includes(body.kind)) throw new OwnerError('kind', 'Choose who the crate is for.');
          return { action, name, kind: body.kind };
        }
        const crate = await store.registry.get(space);
        if (crate?.mode !== 'owned' || crate.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
        if (action === 'review_invite') {
          await checkInviteRecipient(handles, body.handle, body.did);
          return { action: 'invite', space, handle: body.handle, recipientDid: body.did };
        }
        if (action === 'invite') {
          const recipientDid = await handles.didOf(body.handle ?? '');
          if (!recipientDid) throw new OwnerError('handle', 'We couldn’t find that handle. Check the spelling and try again.');
          return { action, space, recipientDid };
        }
        if (action === 'revoke' && /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/.test(body.did ?? '')) return { action, space, recipientDid: body.did };
        if (action === 'members') return { action, space };
        if (action === 'add_agent') {
          if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for you.');
          if (!(await isAgentOf(viewer.did, body.did))) throw new OwnerError('agent', 'That account isn’t verified as your agent.');
          return { action, space, agentDid: body.did };
        }
        if (action === 'approve_agents') {
          const ids = (await store.requestsFor(space)).filter(row => row.kind === 'agent' && row.status === 'pending' && row.expiresAt > Date.now()).map(row => row.id);
          if (!ids.length) throw new OwnerError('request', 'There are no agents waiting to be added.');
          return { action, space, requestIds: ids };
        }
        if (action === 'approve' || action === 'review_approve') {
          const request = (await store.requestsFor(space)).find(row => row.id === body.request);
          if (request?.status !== 'pending' || request.expiresAt <= Date.now()) throw new OwnerError('request', 'That request has expired or was already handled.');
          if (action === 'review_approve' && request.recipientDid !== body.did)
            throw new OwnerError('recipient', 'The request does not match the reviewed account.');
          return { action: 'approve', space, requestId: request.id, recipientDid: request.recipientDid };
        }
        throw new OwnerError('action', 'That request was not valid.');
      },
      async run({ viewer, session, request }) {
        if (request.action === 'create') return crateLink((await actions.create({ viewer, session, ...request })).space,
          request.kind === 'invite' ? '&manage=1' : '');
        if (request.action === 'add_agent') return crateLink((await actions.addAgent({ viewer, session, ...request })).space, '&manage=1#agent=' + encodeURIComponent(request.agentDid));
        if (request.action === 'approve_agents') return crateLink((await actions.approveAgents({ viewer, session, ...request })).space, '&manage=1');
        if (request.action === 'invite' || request.action === 'approve') {
          if (request.action === 'invite' && request.handle !== undefined)
            await checkInviteRecipient(handles, request.handle, request.recipientDid);
          const { space, token } = await actions[request.action]({ viewer, session, ...request });
          if (!token) return crateLink(space, '&manage=1');
          return crateLink(space, '&manage=1#invite=' + token + '&for=' + encodeURIComponent(request.recipientDid));
        }
        if (request.action === 'revoke') return crateLink((await actions.revoke({ viewer, session, ...request })).space, '&manage=1');
        const { space, expired } = await actions.members({ viewer, session, ...request });
        return crateLink(space, '&manage=1&expired=' + expired.length);
      },
    },
    extraRedirects: ['/oauth/mcp-callback'],
    loginScope: discoveryScope(groupHosts),
    groupCreation: groupHosts.length
      ? { scope: groupCreationScope, create: communityCreation({ discovery, registry }) }
      : undefined,
  });
  await capClientRegistrations(storage);
  const router = Router();
  const workspace = createHostedWorkspace({ discovery, handleOf: handles, indexer, hides: hideStore(storage) });
  router.use(mcpRoutes({ origin, oauth, storage, scope: discoveryScope(groupHosts), workspace, controls: crateControls({ origin, store, invites, requests, handles, person: did => person(did), isAgentOf }), handleOf: handles, agentOf, indexedSearch: Boolean(indexer) }).router);
  router.use('/oauth', urlencoded({ extended: false, limit: '4kb' }));
  router.use(oauth.router);
  router.use(discoveryRoutes({ viewer: oauth.viewer, discovery }));
  const person = async did => {
    const [handle, profile, agent] = await Promise.all([handles(did), handles.profile(did), agentOf(did)]);
    return { did, handle, ...profile, ...agent };
  };
  const asked = run => async (viewer, body) => {
    try {
      return await run(viewer, body);
    } catch (error) {
      if (error instanceof OwnerError) throw new WorkspaceError(400, error.userMessage);
      throw error;
    }
  };
  const vaultSwitch = change => async (viewer, body) => {
    try {
      const result = await change(viewer, body);
      discovery.forget(result.space, viewer.did);
      return result;
    } catch (error) {
      if (error instanceof VaultError) throw new WorkspaceError(error.status, error.message, error.code);
      throw error;
    }
  };
  const extra = {
    // Web app only (not MCP): the vault's owner lists it in Crate, read-only.
    enable_vault: vaultSwitch(vaults.enable),
    disable_vault: vaultSwitch(vaults.disable),
    set_members_can_invite: asked((viewer, { space, on }) => requests.setting(viewer, String(space ?? ''), on)),
    request_invite: asked(async (viewer, { space, handle }) => {
      const did = await handles.didOf(handle ?? '');
      if (!did) throw new WorkspaceError(404, 'We couldn’t find that handle.');
      return requests.request(viewer, String(space ?? ''), did);
    }),
    set_auto_approve_agents: asked((viewer, { space, on }) => requests.agentSetting(viewer, String(space ?? ''), on)),
    request_agent: asked((viewer, { space, did }) => requests.requestAgent(viewer, String(space ?? ''), did)),
    dismiss_added: asked((viewer, { space, id }) => requests.dismiss(viewer, String(space ?? ''), id)),
    async list_my_agents(viewer) {
      const dids = await linkedAgents(viewer.did).catch(() => []);
      return { agents: await Promise.all(dids.map(person)) };
    },
    decline_invite_request: asked((viewer, { space, id }) => requests.decline(viewer, String(space ?? ''), id)),
    list_invite_requests: asked(async (viewer, { space }) => {
      const view = await requests.list(viewer, String(space ?? ''));
      const people = rows => Promise.all((rows ?? []).map(async row => ({ ...row, requester: await person(row.requesterDid), recipient: await person(row.recipientDid) })));
      return { ...view, requests: await people(view.requests), ...(view.added ? { added: await people(view.added) } : {}), ...(view.ownerDid ? { owner: await person(view.ownerDid) } : {}) };
    }),
    async profile(_viewer, { did }) {
      if (!/^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/.test(did ?? '')) throw new WorkspaceError(400, 'Expected a DID.');
      return person(did);
    },
    async resolve_handle(_viewer, { handle }) {
      const did = await handles.didOf(handle ?? '');
      if (!did) throw new WorkspaceError(404, 'We couldn’t find that handle.');
      return person(did);
    },
    async list_members(viewer, { space }) {
      const crate = await store.registry.get(space ?? '');
      if (crate?.mode !== 'owned' || crate.ownerDid !== viewer.did) throw new WorkspaceError(403, 'Only the crate’s owner can manage it.');
      const rows = await invites.pending(space);
      return { kind: crate.kind, members: await Promise.all(rows.map(async row => ({ ...row, ...(await person(row.recipientDid)) }))) };
    },
    async view_invite(viewer, { token }) {
      const view = await invites.view(viewer, token);
      return view.status === 'ready' || view.status === 'wrong-account'
        ? { ...view, owner: await person(view.ownerDid), recipient: await person(view.recipientDid) }
        : view;
    },
    async accept_invite(viewer, { token }) {
      try {
        return await invites.accept(viewer, token);
      } catch (error) {
        if (error instanceof OwnerError) throw new WorkspaceError(403, error.userMessage);
        throw error;
      }
    },
    async can_create(viewer) {
      if (!groupHosts.length) return { community: false };
      const groups = await Promise.all(discovery.groupHosts().map(host => actorGroups(viewer, host, publicFetch).catch(() => new Set())));
      return { community: groups.some(set => set.size > 0) };
    },
  };
  router.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/api/session', async (req, res) => {
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    return res.json({ did: viewer.did, handle: viewer.handle, ...(await handles.profile(viewer.did)), ...(await agentOf(viewer.did)), canCreateCommunity: groupHosts.length > 0, ...(indexer && { indexedSearch: true }), features: { vaultReader: vaultReaderEnabledFor(viewer.did) } });
  });
  router.post('/api/operations/:name', operationBody, async (req, res) => {
    if (req.headers.origin !== origin) return res.sendStatus(403);
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.status(401).json({ error: 'Sign in to see your Crates.' });
    try {
      const handler = Object.hasOwn(extra, req.params.name) ? extra[req.params.name] : undefined;
      return res.json(handler ? await handler(viewer, req.body ?? {}) : await workspace.run(viewer, req.params.name, req.body ?? {}));
    } catch (error) {
      if (error instanceof WorkspaceError) return res.status(error.status).json({ error: error.message, ...(error.code && { code: error.code }) });
      if (['RecordNotFound', 'RepoNotFound'].includes(error.error)) {
        return res.status(404).json({ error: 'Document unavailable.' });
      }
      console.error('Operation failed:', req.params.name, reasonCode(error), error?.message);
      return res.status(503).json({ error: 'Crate access is temporarily unavailable (' + reasonCode(error) + ').', code: reasonCode(error) });
    }
  });
  return router;
}
