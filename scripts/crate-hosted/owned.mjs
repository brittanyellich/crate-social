import { createHash, randomBytes } from 'node:crypto';
import { crateType, documentCollection } from './discovery.mjs';

export const inviteTtl = 14 * 24 * 3600_000;
const forever = Date.UTC(9999, 0);
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/;
const hash = token => createHash('sha256').update(token).digest('base64url');

// Asked of the owner for one management action, then signed out.
export const ownerScope = 'atproto space:' + crateType + '?collection=' + documentCollection +
  '&action=read&action=create&manage=create&manage=update';

export class OwnerError extends Error {
  constructor(step, userMessage) {
    super(userMessage);
    this.step = step;
    this.userMessage = userMessage;
  }
}

export const ownedPolicy = () => ({
  $type: 'com.atproto.memberspace.policy',
  publicRead: false, publicWrite: false, publishPolicy: false, publishMembers: false,
});

function crateKey(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'crate';
  return slug + '-' + randomBytes(5).toString('hex');
}

// Crate's record of the crates people own and the invites they sent. Space
// membership itself lives with the owner's PDS; these only decide what to list.
export function ownedStore(storage, now = Date.now) {
  const registry = storage.scoped('registry', 'crate', forever);
  const invites = storage.scoped('registry', 'invite', forever);
  const requests = storage.scoped('registry', 'inviteRequest', forever);
  return {
    registry,
    async requestsFor(space) {
      return (await requests.list()).map(row => row.value).filter(request => request.space === space);
    },
    async saveRequest(request) {
      await requests.set(request.id, request);
    },
    async dropRequest(id) {
      await requests.del(id);
    },
    async invitesFor(space) {
      return (await invites.list()).map(row => row.value).filter(invite => invite.space === space);
    },
    // An invite starts membership at once, so its recipient sees the crate
    // before opening the link; discovery still checks real Space access.
    async pendingEntries() {
      return (await invites.list()).map(row => row.value)
        .filter(invite => !invite.acceptedAt && invite.expiresAt > now())
        .map(({ space, name, ownerDid, recipientDid }) => ({ space, mode: 'invited', write: true, name, recipientDid, ownerDid }));
    },
    async invite(token) {
      return invites.get(hash(token));
    },
    async saveInvite(invite) {
      await invites.set(invite.id, invite);
    },
    async dropInvite(id) {
      await invites.del(id);
    },
    hash,
  };
}

// The owner hide list, one entry per crate: documents its owner has hidden.
// The documents themselves stay in their authors' accounts; Crate stops
// showing them to anyone but the owner.
export function hideStore(storage, now = Date.now) {
  const hides = storage.scoped('registry', 'hide', forever);
  const read = async space => (await hides.get(space))?.entries ?? {};
  return {
    async list(space) {
      return new Set(Object.keys(await read(space)));
    },
    async hide(space, uri, by) {
      const entries = await read(space);
      if (!entries[uri]) await hides.set(space, { space, entries: { ...entries, [uri]: { by, at: new Date(now()).toISOString() } } });
    },
    async unhide(space, uri) {
      const { [uri]: _dropped, ...entries } = await read(space);
      if (Object.keys(entries).length) await hides.set(space, { space, entries });
      else await hides.del(space);
    },
  };
}

// Owners have this on unless they turn it off: it only admits accounts bound
// by ident.link to someone already in the crate, re-verified at approval.
export const autoApprovesAgents = crate => crate.autoApproveAgents !== false;

export function ownerActions({ store, now = Date.now, isAgentOf = async () => false, accessChanged = () => {} }) {
  async function call(session, nsid, body) {
    const response = await session.fetchHandler('/xrpc/' + nsid, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(nsid + ' failed'), { step: nsid.split('.').pop(), error: result.error, status: response.status });
    return result;
  }

  async function owned(viewer, space) {
    const entry = await store.registry.get(space);
    if (entry?.mode !== 'owned' || entry.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
    return entry;
  }

  async function removeMember(session, space, did) {
    try {
      await call(session, 'com.atproto.memberspace.removeMembers', { space, dids: [did] });
    } finally {
      accessChanged(space, did);
    }
    for (const invite of await store.invitesFor(space)) {
      if (invite.recipientDid === did) await store.dropInvite(invite.id);
    }
    await store.registry.del(space + '|' + did);
    accessChanged(space, did);
  }

  // An agent joins directly: membership plus a list entry, no invite link.
  async function admit(crate, agentDid, forDid) {
    for (const old of await store.invitesFor(crate.space)) if (old.recipientDid === agentDid) await store.dropInvite(old.id);
    await store.saveInvite({
      id: hash(randomBytes(24).toString('base64url')), space: crate.space, name: crate.name, ownerDid: crate.ownerDid,
      recipientDid: agentDid, agentOf: forDid, createdAt: now(), expiresAt: forever, acceptedAt: now(),
    });
    await store.registry.set(crate.space + '|' + agentDid, {
      space: crate.space, mode: 'invited', write: true, name: crate.name, recipientDid: agentDid, ownerDid: crate.ownerDid, agentOf: forDid,
    });
  }

  // Each action runs with a session the owner approved for it alone.
  return {
    async create({ viewer, session, name, kind }) {
      if (!['private', 'invite'].includes(kind)) throw new OwnerError('kind', 'Choose who the crate is for.');
      const skey = crateKey(name);
      const { space } = await call(session, 'com.atproto.space.createSpace', { spaceType: crateType, skey, policy: ownedPolicy() });
      await call(session, 'com.atproto.space.createRecord', {
        space, repo: viewer.did, collection: documentCollection,
        record: {
          $type: documentCollection, path: 'README.md', createdAt: new Date(now()).toISOString(),
          markdown: kind === 'private'
            ? `# ${name}\n\nOnly you can read and write this crate.`
            : `# ${name}\n\nEveryone you invite can read this crate and add documents.`,
        },
      }).catch(error => console.error('Owned crate README failed:', error.error ?? error.message));
      await store.registry.set(space, { space, mode: 'owned', kind, name, ownerDid: viewer.did });
      return { space };
    },

    async invite({ viewer, session, space, recipientDid }) {
      const crate = await owned(viewer, space);
      if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for you.');
      if (!didPattern.test(recipientDid ?? '') || recipientDid === viewer.did) throw new OwnerError('recipient', 'Choose someone else to invite.');
      // Membership starts now; accepting only adds the crate to their list.
      await call(session, 'com.atproto.memberspace.putMembers', { space, members: [{ did: recipientDid, read: true, write: true }] });
      for (const old of await store.invitesFor(space)) {
        if (old.recipientDid === recipientDid && !old.acceptedAt) await store.dropInvite(old.id);
      }
      const token = randomBytes(24).toString('base64url');
      await store.saveInvite({
        id: hash(token), space, name: crate.name, ownerDid: viewer.did, recipientDid,
        createdAt: now(), expiresAt: now() + inviteTtl,
      });
      return { space, token };
    },

    // Approving a member's request is a normal owner invite, made with the owner's fresh session.
    async approve({ viewer, session, space, requestId, recipientDid }) {
      const request = (await store.requestsFor(space)).find(row => row.id === requestId);
      if (request?.status !== 'pending' || request.expiresAt <= now()) throw new OwnerError('request', 'That request has expired or was already handled.');
      if (recipientDid !== undefined && request.recipientDid !== recipientDid)
        throw new OwnerError('recipient', 'The request does not match the reviewed account.');
      if (request.kind === 'agent') return this.approveAgents({ viewer, session, space, requestIds: [request.id] });
      const result = await this.invite({ viewer, session, space, recipientDid: request.recipientDid });
      await store.saveRequest({ ...request, status: 'approved', token: result.token, expiresAt: now() + inviteTtl });
      return result;
    },

    async addAgent({ viewer, session, space, agentDid }) {
      const crate = await owned(viewer, space);
      if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for you.');
      if (!(await isAgentOf(viewer.did, agentDid, { fresh: true }))) throw new OwnerError('agent', 'That account isn’t verified as your agent.');
      await call(session, 'com.atproto.memberspace.putMembers', { space, members: [{ did: agentDid, read: true, write: true }] });
      await admit(crate, agentDid, viewer.did);
      await store.saveRequest({ id: randomBytes(12).toString('base64url'), kind: 'agent', space, requesterDid: viewer.did, recipientDid: agentDid, createdAt: now(), expiresAt: now() + inviteTtl, status: 'approved' });
      return { space, added: [{ agentDid, forDid: viewer.did }], skipped: [] };
    },

    // Members' agents, in one owner approval. Each binding is checked again
    // now; anything that no longer verifies is skipped and flagged.
    async approveAgents({ viewer, session, space, requestIds }) {
      const crate = await owned(viewer, space);
      const pending = (await store.requestsFor(space)).filter(row => row.kind === 'agent' && row.status === 'pending' &&
        row.expiresAt > now() && (!requestIds || requestIds.includes(row.id)));
      const added = [], skipped = [];
      for (const request of pending) {
        const member = await store.registry.get(space + '|' + request.requesterDid);
        const ok = member?.mode === 'invited' && await isAgentOf(request.requesterDid, request.recipientDid, { fresh: true });
        (ok ? added : skipped).push(request);
      }
      if (added.length) {
        await call(session, 'com.atproto.memberspace.putMembers', { space, members: added.map(row => ({ did: row.recipientDid, read: true, write: true })) });
      }
      for (const request of added) {
        await admit(crate, request.recipientDid, request.requesterDid);
        await store.saveRequest({ ...request, status: 'approved', expiresAt: now() + inviteTtl });
      }
      for (const request of skipped) await store.saveRequest({ ...request, status: 'unverified' });
      const view = row => ({ agentDid: row.recipientDid, forDid: row.requesterDid });
      return { space, added: added.map(view), skipped: skipped.map(view) };
    },

    async revoke({ viewer, session, space, recipientDid }) {
      await owned(viewer, space);
      await removeMember(session, space, recipientDid);
      return { space };
    },

    // Opening the member list also ends invites nobody accepted in time.
    async members({ viewer, session, space }) {
      await owned(viewer, space);
      const expired = [];
      for (const invite of await store.invitesFor(space)) {
        if (!invite.acceptedAt && invite.expiresAt <= now()) {
          await removeMember(session, space, invite.recipientDid);
          expired.push(invite.recipientDid);
        }
      }
      for (const request of await store.requestsFor(space)) if (request.expiresAt <= now()) await store.dropRequest(request.id);
      return { space, expired };
    },
  };
}

// The invitee proves who they are by signing in; the invite names exactly them.
export function inviteAcceptance({ store, now = Date.now }) {
  return {
    async view(viewer, token) {
      const invite = typeof token === 'string' && token.length < 100 ? await store.invite(token) : undefined;
      if (!invite || invite.expiresAt <= now()) return { status: 'expired' };
      if (invite.acceptedAt) return { status: invite.recipientDid === viewer.did ? 'accepted' : 'used', space: invite.space };
      return { status: invite.recipientDid === viewer.did ? 'ready' : 'wrong-account', name: invite.name, ownerDid: invite.ownerDid, recipientDid: invite.recipientDid };
    },
    async accept(viewer, token) {
      const invite = typeof token === 'string' && token.length < 100 ? await store.invite(token) : undefined;
      if (!invite || invite.expiresAt <= now()) throw new OwnerError('invite', 'This invite has expired or was revoked.');
      if (invite.recipientDid !== viewer.did) throw new OwnerError('invite', 'This invite is for a different account.');
      if (!invite.acceptedAt) {
        await store.registry.set(invite.space + '|' + viewer.did, {
          space: invite.space, mode: 'invited', write: true, name: invite.name, recipientDid: viewer.did, ownerDid: invite.ownerDid,
        });
        await store.saveInvite({ ...invite, acceptedAt: now() });
      }
      return { space: invite.space };
    },
    async pending(space) {
      return (await store.invitesFor(space)).map(({ recipientDid, createdAt, expiresAt, acceptedAt }) =>
        ({ recipientDid, createdAt, expiresAt, accepted: Boolean(acceptedAt), expired: !acceptedAt && expiresAt <= now() }));
    },
  };
}

// Members ask; only the owner's own approval ever touches the space's membership.
export function inviteRequests({ store, now = Date.now, isAgentOf = async () => false }) {
  async function owned(space) {
    const crate = await store.registry.get(space);
    if (crate?.mode !== 'owned') throw new OwnerError('crate', 'That crate wasn’t found.');
    return crate;
  }
  async function live(space) {
    const rows = [];
    for (const request of await store.requestsFor(space)) {
      if (request.expiresAt <= now()) await store.dropRequest(request.id);
      else rows.push(request);
    }
    return rows;
  }
  const view = ({ token, ...request }) => ({ ...request, ...(token ? { invite: token } : {}) });
  return {
    async setting(viewer, space, on) {
      const crate = await owned(space);
      if (crate.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
      if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for you.');
      await store.registry.set(space, { ...crate, membersCanInvite: on === true });
      if (on !== true) for (const request of await store.requestsFor(space)) if (request.status === 'pending' && request.kind !== 'agent') await store.dropRequest(request.id);
      return { membersCanInvite: on === true };
    },
    async agentSetting(viewer, space, on) {
      const crate = await owned(space);
      if (crate.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
      if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for you.');
      await store.registry.set(space, { ...crate, autoApproveAgents: on === true });
      return { autoApproveAgents: on === true };
    },
    // A member adding their own agent asks the owner. This works even with
    // member invites off; only a two-way verified agent of the member counts.
    async requestAgent(viewer, space, agentDid) {
      const crate = await owned(space);
      const member = await store.registry.get(space + '|' + viewer.did);
      if (member?.mode !== 'invited' || member.ownerDid !== crate.ownerDid) throw new OwnerError('member', 'Only members of this crate can add their agent.');
      if (crate.kind !== 'invite') throw new OwnerError('kind', 'This crate is just for its owner.');
      if (!didPattern.test(agentDid ?? '') || !(await isAgentOf(viewer.did, agentDid))) throw new OwnerError('agent', 'That account isn’t verified as your agent.');
      if (agentDid === crate.ownerDid || await store.registry.get(space + '|' + agentDid)) throw new OwnerError('recipient', 'Your agent is already in this crate.');
      for (const old of await live(space)) if (old.recipientDid === agentDid) await store.dropRequest(old.id);
      const request = { id: randomBytes(12).toString('base64url'), kind: 'agent', space, requesterDid: viewer.did, recipientDid: agentDid, createdAt: now(), expiresAt: now() + inviteTtl, status: 'pending' };
      await store.saveRequest(request);
      return view(request);
    },
    async request(viewer, space, recipientDid) {
      const crate = await owned(space);
      const member = await store.registry.get(space + '|' + viewer.did);
      if (member?.mode !== 'invited' || member.ownerDid !== crate.ownerDid) throw new OwnerError('member', 'Only members of this crate can ask to invite people.');
      if (crate.kind !== 'invite' || !crate.membersCanInvite) throw new OwnerError('setting', 'The owner hasn’t turned on member invites for this crate.');
      if (!didPattern.test(recipientDid ?? '') || recipientDid === viewer.did) throw new OwnerError('recipient', 'Choose someone else to invite.');
      const invited = (await store.invitesFor(space)).some(invite => invite.recipientDid === recipientDid && invite.expiresAt > now());
      if (recipientDid === crate.ownerDid || invited || await store.registry.get(space + '|' + recipientDid)) throw new OwnerError('recipient', 'They’re already in this crate.');
      for (const old of await live(space)) {
        if (old.requesterDid === viewer.did && old.recipientDid === recipientDid) await store.dropRequest(old.id);
      }
      const request = { id: randomBytes(12).toString('base64url'), space, requesterDid: viewer.did, recipientDid, createdAt: now(), expiresAt: now() + inviteTtl, status: 'pending' };
      await store.saveRequest(request);
      return view(request);
    },
    async decline(viewer, space, id) {
      const crate = await owned(space);
      if (crate.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
      const request = (await live(space)).find(row => row.id === id && (row.status === 'pending' || row.status === 'unverified'));
      if (request) await store.saveRequest({ ...request, status: 'declined' });
      return { space };
    },
    async dismiss(viewer, space, id) {
      const crate = await owned(space);
      if (crate.ownerDid !== viewer.did) throw new OwnerError('owner', 'Only the crate’s owner can manage it.');
      const request = (await live(space)).find(row => row.id === id && row.status === 'approved');
      if (request) await store.saveRequest({ ...request, seen: true });
      return { space };
    },
    // The owner sees pending requests; a member sees only their own.
    async list(viewer, space) {
      const crate = await owned(space);
      if (crate.ownerDid === viewer.did) {
        const rows = await live(space);
        return {
          role: 'owner', membersCanInvite: Boolean(crate.membersCanInvite), autoApproveAgents: autoApprovesAgents(crate),
          requests: rows.filter(row => row.status === 'pending' || row.status === 'unverified').map(view),
          added: rows.filter(row => row.kind === 'agent' && row.status === 'approved' && !row.seen).map(view),
        };
      }
      const member = await store.registry.get(space + '|' + viewer.did);
      if (member?.mode !== 'invited') throw new OwnerError('member', 'Only members of this crate can see its invite requests.');
      return {
        role: 'member', ownerDid: crate.ownerDid, agentsAllowed: crate.kind === 'invite', membersCanInvite: crate.kind === 'invite' && Boolean(crate.membersCanInvite),
        requests: (await live(space)).filter(row => row.requesterDid === viewer.did).map(view),
      };
    },
  };
}
