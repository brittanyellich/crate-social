import { OwnerError } from './owned.mjs';
import { WorkspaceError } from './workspace.mjs';

const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/;

// Crate controls for agents (MCP). Reads answer directly. Changes never run
// on an agent's word: each returns an approval link that the crate's owner
// opens, confirms in the app and approves on their own PDS (the same
// /oauth/owner-action round-trip as the People dialog). An agent can't
// approve its own request or widen its own access, because the change runs
// only with the owner's session, re-checked when the owner approves.
export function crateControls({ origin, store, invites, requests, handles, person = async did => ({ did }), isAgentOf = async () => false }) {
  // The owner, or an account verified as the owner's agent (ident.link).
  async function ownerSide(viewer, space) {
    const crate = typeof space === 'string' ? await store.registry.get(space) : undefined;
    if (crate?.mode !== 'owned') throw new WorkspaceError(404, 'That crate wasn’t found, or you don’t own it.', 'not_found');
    if (crate.ownerDid === viewer.did) return { crate, owner: { did: crate.ownerDid } };
    if (await isAgentOf(crate.ownerDid, viewer.did)) return { crate, owner: { did: crate.ownerDid } };
    throw new WorkspaceError(403, 'Only the crate’s owner, or the owner’s own verified agents, can do this.', 'not_owner');
  }
  const approval = (action, fields, summary) => {
    const link = new URL('/app/', origin);
    link.searchParams.set('approve', action);
    for (const [name, value] of Object.entries(fields)) link.searchParams.set(name, value);
    return {
      status: 'needs_owner_approval',
      approvalUrl: link.href,
      summary,
      next: 'Send this link to the crate’s owner. Nothing changes until they open it, confirm, and approve with their own account.',
    };
  };
  const wrap = error => {
    if (error instanceof OwnerError) throw new WorkspaceError(403, error.userMessage, error.step);
    throw error;
  };

  const ops = {
    async list_members(viewer, { space }) {
      const { crate } = await ownerSide(viewer, space);
      const rows = await invites.pending(space);
      return { kind: crate.kind, members: await Promise.all(rows.map(async row => ({ ...row, ...(await person(row.recipientDid)) }))) };
    },
    async list_access_requests(viewer, { space }) {
      const { owner } = await ownerSide(viewer, space).catch(error => error.code === 'not_owner' ? { owner: viewer } : Promise.reject(error));
      const view = await requests.list(owner, space).catch(wrap);
      return { ...view, requests: await Promise.all((view.requests ?? []).map(async row => ({ ...row, recipient: await person(row.recipientDid) }))) };
    },
    async invite_member(viewer, { space, handle }) {
      const { crate } = await ownerSide(viewer, space);
      if (crate.kind !== 'invite') throw new WorkspaceError(400, 'This crate is just for its owner; it can’t have members.', 'private_crate');
      const did = await handles.didOf(handle ?? '');
      if (!did) throw new WorkspaceError(404, 'We couldn’t find that handle.', 'unknown_handle');
      return approval('invite', { space, handle }, 'Invite ' + handle + ' to “' + crate.name + '”.');
    },
    async remove_member(viewer, { space, did }) {
      const { crate } = await ownerSide(viewer, space);
      if (!didPattern.test(did ?? '')) throw new WorkspaceError(400, 'Pass the member’s DID from list_members.', 'bad_did');
      if (did === crate.ownerDid) throw new WorkspaceError(400, 'The owner can’t be removed.', 'owner');
      return approval('revoke', { space, did }, 'Remove ' + did + ' from “' + crate.name + '” (or cancel their invite).');
    },
    async approve_request(viewer, { space, request }) {
      const { crate } = await ownerSide(viewer, space);
      const row = (await store.requestsFor(space)).find(entry => entry.id === request);
      if (row?.status !== 'pending' || row.expiresAt <= Date.now()) throw new WorkspaceError(404, 'That request has expired or was already handled.', 'request');
      if (row.kind === 'agent') return approval('approve_agents', { space }, 'Add the agents waiting to join “' + crate.name + '”.');
      return approval('approve', { space, request }, 'Approve the invite for ' + row.recipientDid + ' to “' + crate.name + '”.');
    },
    async create_crate(_viewer, { name, kind }) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed || trimmed.length > 120) throw new WorkspaceError(400, 'Name the crate (up to 120 characters).', 'name');
      if (!['private', 'invite'].includes(kind)) throw new WorkspaceError(400, 'kind is private (just the owner) or invite (shared).', 'kind');
      return approval('create', { name: trimmed, kind }, 'Create the ' + (kind === 'invite' ? 'shared' : 'private') + ' crate “' + trimmed + '”, owned by whoever approves.');
    },
  };
  return {
    async ownInvitation(viewer, space) {
      // Keep the existing roster permission check and never resolve profiles.
      await ownerSide(viewer, space);
      const own = (await invites.pending(space)).filter(row => row.recipientDid === viewer.did);
      if (own.length !== 1) return 'unknown';
      const { accepted, expired } = own[0];
      if (accepted === true && expired === false) return 'accepted';
      if (accepted !== false) return 'unknown';
      return expired === true ? 'expired' : expired === false ? 'pending' : 'unknown';
    },
    has: operation => Object.hasOwn(ops, operation),
    run: (viewer, operation, args = {}) => ops[operation](viewer, args),
  };
}
