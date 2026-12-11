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
export function ownedStore(storage) {
  const registry = storage.scoped('registry', 'crate', forever);
  const invites = storage.scoped('registry', 'invite', forever);
  return {
    registry,
    async invitesFor(space) {
      return (await invites.list()).map(row => row.value).filter(invite => invite.space === space);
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

export function ownerActions({ store, now = Date.now }) {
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
    await call(session, 'com.atproto.memberspace.removeMembers', { space, dids: [did] });
    for (const invite of await store.invitesFor(space)) {
      if (invite.recipientDid === did) await store.dropInvite(invite.id);
    }
    await store.registry.del(space + '|' + did);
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
