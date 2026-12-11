import { randomBytes } from 'node:crypto';
import { actorGroups, crateType, documentCollection } from './discovery.mjs';
import { publicFetch } from './public-network.mjs';

const registryTtl = Date.UTC(9999, 0);

export class CommunityError extends Error {
  constructor(step, userMessage) {
    super(userMessage);
    this.step = step;
    this.userMessage = userMessage;
  }
}

// Community crates are owned by the group and follow its roles: every member
// reads and adds their own documents, so joining or leaving the community is
// the only access change. Admins may also write as the group (the README).
export function communityPolicy() {
  return {
    $type: 'org.atgrp.policy',
    publicRead: false,
    unlisted: false,
    grants: [
      { role: 'member', read: true, write: true },
      {
        role: 'admin', read: true, write: true,
        permissions: [`space:${crateType}?collection=${documentCollection}&action=create&action=update&action=delete`],
      },
    ],
  };
}

export function communityRegistry(storage) {
  const store = storage.scoped('registry', 'crate', registryTtl);
  return {
    async list() {
      return (await store.list()).map(row => row.value);
    },
    async add(entry) {
      await store.set(entry.space, entry);
    },
  };
}

function crateKey(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'crate';
  return slug + '-' + randomBytes(5).toString('hex');
}

async function pdsOf(did, fetch) {
  const url = did.startsWith('did:plc:')
    ? 'https://plc.directory/' + did
    : did.startsWith('did:web:') ? 'https://' + did.slice(8) + '/.well-known/did.json' : undefined;
  if (!url) return undefined;
  const response = await fetch(new URL(url), { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) return undefined;
  const document = await response.json();
  const endpoint = document.service?.find(service => service.id === '#atproto_pds' || service.id === did + '#atproto_pds')?.serviceEndpoint;
  return typeof endpoint === 'string' ? new URL(endpoint).origin : undefined;
}

export function communityCreation({ discovery, registry, fetch = publicFetch }) {
  async function call(session, nsid, body) {
    const response = await session.fetchHandler('/xrpc/' + nsid, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(nsid + ' failed'), { step: nsid.split('.').pop(), error: result.error, status: response.status });
    return result;
  }

  return async function create({ viewer, session, grantedScope, name }) {
    const group = session.did;
    const origin = await pdsOf(group, fetch);
    const host = discovery.groupHosts().find(candidate => candidate.origin === origin);
    if (!host) throw new CommunityError('host', 'That account isn’t a community on a host Crate supports yet.');
    const granted = grantedScope.split(' ');
    if (!granted.some(scope => scope.startsWith('space:' + crateType) && scope.includes('manage=create'))) {
      throw new CommunityError('granted-scope', 'Your role in that community can’t create spaces. Ask one of its admins.');
    }
    const memberships = await actorGroups(viewer, host, fetch).catch(error => {
      console.error('Community crate membership check failed:', error.reason, error.status ?? '');
      throw new CommunityError('membership-lookup', 'Crate couldn’t confirm your membership in that community. Sign out, sign in again, and retry.');
    });
    if (!memberships.has(group)) {
      throw new CommunityError('membership', 'Only members of that community can create its crates.');
    }

    const skey = crateKey(name);
    const { space } = await call(session, 'com.atproto.space.createSpace', { spaceType: crateType, skey, policy: communityPolicy() });
    await call(session, 'com.atproto.space.createRecord', {
      space, repo: group, collection: documentCollection,
      record: {
        $type: documentCollection, path: 'README.md', createdAt: new Date().toISOString(),
        markdown: `# ${name}\n\nThis crate belongs to the community. Every member can read it and add documents.`,
      },
    }).catch(error => console.error('Community crate README failed:', error.error ?? error.message));
    await registry.add({ space, mode: 'group', name, host: host.audience, groupDid: group, createdBy: viewer.did })
      .catch(error => { throw Object.assign(error, { step: 'register' }); });
    return space;
  };
}
