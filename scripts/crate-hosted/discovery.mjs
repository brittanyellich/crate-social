import { buildSpaceCredentialProvider } from '@atproto/lex-space';
import { SpaceRef } from '@atproto/syntax';
import { publicFetch } from './public-network.mjs';
import { vaultType } from './vaults.mjs';

export const groupMembershipMethod = 'org.atgrp.internal.getActorGroups';
export const crateType = 'social.crate.experimental.documents';
export const documentCollection = 'social.crate.experimental.document';
// Readers may add and edit their own documents in community crates.
const viewerSpaceScope = 'space:' + crateType + '?authority=*&collection=' + documentCollection +
  '&action=read&action=create&action=update&action=delete';
// Asked of a group, approved by one of its admins, to create a community crate.
export const groupCreationScope = 'atproto space:' + crateType + '?collection=' + documentCollection +
  '&action=create&manage=create';
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/;
// Credential mints per listing run in parallel, bounded per viewer request.
const mintConcurrency = 8;

export function discoveryCredentials(session, fetch = publicFetch) {
  return buildSpaceCredentialProvider({
    fetch,
    delegationTokenProvider: async (space, { signal }) => {
      const query = new URLSearchParams({ space: space.toString() });
      const response = await session.fetchHandler('/xrpc/com.atproto.space.getDelegationToken?' + query, { signal });
      const body = await response.json();
      if (!response.ok || typeof body.token !== 'string') {
        throw Object.assign(new Error('Space delegation unavailable'), { error: body.error, status: response.status });
      }
      return body.token;
    },
  });
}

// OAuth rpc: scopes and service auth name the host's #atgrp service, not just its DID.
export function serviceAudience(host) {
  return host.audience.includes('#') ? host.audience : host.audience + '#atgrp';
}

const lookupError = (reason, status) => Object.assign(new Error('Group Host membership unavailable: ' + reason), { reason, status });

export async function actorGroups(viewer, host, fetch) {
  const authorization = new URLSearchParams({ aud: serviceAudience(host), lxm: groupMembershipMethod });
  const tokenResponse = await viewer.session.fetchHandler('/xrpc/com.atproto.server.getServiceAuth?' + authorization, {
    signal: AbortSignal.timeout(5000),
  });
  const token = tokenResponse.ok && (await tokenResponse.json()).token;
  if (typeof token !== 'string') throw lookupError('service-auth', tokenResponse.status);

  let cursor;
  const memberships = new Set();
  for (let page = 0; page < 10; page++) {
    const url = new URL('/xrpc/' + groupMembershipMethod, host.origin);
    url.search = new URLSearchParams({ actor: viewer.did, limit: '100', ...(cursor && { cursor }) });
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!response.ok) throw lookupError('host', response.status);
    const body = await response.json();
    for (const group of body.groups) {
      if (didPattern.test(group.did) && !group.deactivated) memberships.add(group.did);
    }
    cursor = body.cursor;
    if (!cursor) return memberships;
  }
  throw new Error('Group Host membership pagination incomplete');
}

export function discoveryScope(groupHosts = []) {
  const groupScopes = groupHosts.map(host =>
    'rpc:' + groupMembershipMethod + '?' + new URLSearchParams({ aud: serviceAudience(host) }));
  return ['atproto', viewerSpaceScope, ...new Set(groupScopes)].join(' ');
}

// Every scope a sign-in from this client may ask for: the client metadata must
// list a superset of each request.
export function clientScope(groupHosts = []) {
  return [...new Set([...discoveryScope(groupHosts).split(' '), ...groupCreationScope.split(' ')])].join(' ');
}

// Successful access checks may be reused for up to checkTtlMs, per viewer DID
// and Space, in this process only. Denials and unconfirmed checks are never
// cached. forget() drops entries the moment this server changes access.
export function createDiscovery({ entries, groupHosts, registry = async () => [], vaults = async () => [], fetch = publicFetch, credentials = discoveryCredentials, checkTtlMs = 0, now = Date.now }) {
  if (!Array.isArray(entries) || entries.length > 100 || !Array.isArray(groupHosts) || groupHosts.length > 8) {
    throw new Error('Expected a bounded pilot registry and Group Host list');
  }
  const hosts = new Map();
  for (const host of groupHosts) {
    const origin = new URL(host.origin);
    if (origin.protocol !== 'https:' || origin.origin !== host.origin || !didPattern.test(host.audience)) {
      throw new Error('Group Hosts require a configured HTTPS origin and service DID');
    }
    if (hosts.has(host.audience)) throw new Error('Duplicate Group Host audience');
    hosts.set(host.audience, host);
  }
  const candidate = entry => {
    const ref = SpaceRef.parse(entry.space);
    if (ref.spaceType !== crateType || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 120) {
      throw new Error('Expected a compatible Crate Space and name');
    }
    if (entry.mode === 'group' && hosts.has(entry.host) && ref.spaceDid === entry.groupDid) {
      return { ...entry, ref, host: hosts.get(entry.host) };
    }
    if (entry.mode === 'invited' && didPattern.test(entry.recipientDid ?? '')) {
      return { ...entry, ref };
    }
    if (entry.mode === 'owned' && entry.ownerDid === ref.spaceDid) {
      return { ...entry, ref };
    }
    throw new Error('Crate entry must bind a Group Host and group authority or an exact invitee DID');
  };
  const configured = entries.map(candidate);

  async function admitted(viewer, only) {
    if (!didPattern.test(viewer?.did ?? '') || viewer?.session?.did !== viewer.did) {
      throw new Error('Discovery requires a verified viewer session');
    }
    const proofs = credentials(viewer.session, fetch);
    const groups = new Map();
    let incomplete = false;
    const reasons = new Set();
    const known = new Set(configured.map(entry => entry.ref.toString()));
    const created = [];
    for (const entry of await registry()) {
      try {
        const parsed = candidate(entry);
        if (!known.has(parsed.ref.toString())) created.push(parsed);
      } catch {
        incomplete = true;
      }
    }
    const memberships = host => {
      if (!groups.has(host.audience)) {
        groups.set(host.audience, actorGroups(viewer, host, fetch).catch(failure => {
          incomplete = true;
          reasons.add('group-host:' + (failure.reason ?? 'error'));
          console.error('Group membership lookup failed:', failure.reason, failure.status ?? '');
          return new Set();
        }));
      }
      return groups.get(host.audience);
    };
    const admit = async entry => {
      if (entry.mode === 'invited' && entry.recipientDid !== viewer.did) return undefined;
      if (entry.mode === 'owned' && entry.ownerDid !== viewer.did) return undefined;
      if (entry.mode === 'group' && !(await memberships(entry.host)).has(entry.groupDid)) return undefined;
      try {
        // Mint a fresh viewer-scoped credential. A nomination from an invite
        // or Group Host cannot by itself expose a private Space name.
        await proofs(entry.ref, { renew: true, signal: AbortSignal.timeout(5000) });
      } catch (failure) {
        const denied = ['SpaceNotFound', 'SpaceDeleted', 'NotAuthorized', 'AppNotAuthorized', 'UserNotAuthorized']
          .includes(failure.error);
        if (!denied) {
          incomplete = true;
          reasons.add('space:' + (failure.error ?? 'error'));
        }
        return undefined;
      }
      const space = entry.ref.toString();
      return {
        space, name: entry.name, mode: entry.mode,
        ...(entry.write && { write: true }),
        ...(entry.kind && { kind: entry.kind }),
      };
    };
    const entries = [...configured, ...created].filter(entry => only === undefined || entry.ref.toString() === only);
    const results = new Array(entries.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(mintConcurrency, entries.length) }, async () => {
      while (next < entries.length) {
        const at = next++;
        results[at] = await admit(entries[at]);
      }
    }));
    const crates = new Map();
    for (const crate of results) if (crate) crates.set(crate.space, crate);
    // FieldNotes vaults an owner switched on: listed for that owner only,
    // read-only, with no credential minted (sign-in has no vault scope).
    // Only the viewer's own rows are read, so a bad row affects its owner alone.
    let opted = [];
    try {
      opted = await vaults(viewer.did);
    } catch {
      incomplete = true;
      reasons.add('vaults');
    }
    for (const entry of opted) {
      let ref;
      try {
        ref = SpaceRef.parse(entry.space);
      } catch {}
      if (ref?.spaceType !== vaultType || entry.mode !== 'vault' || entry.ownerDid !== ref.spaceDid ||
          typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 120) {
        incomplete = true;
        continue;
      }
      const space = ref.toString();
      if (entry.ownerDid !== viewer.did || (only !== undefined && space !== only) || crates.has(space)) continue;
      crates.set(space, { space, name: entry.name, mode: 'vault', format: 'fieldnotes', readOnly: true });
    }
    return { crates: [...crates.values()], incomplete, ...(reasons.size && { reasons: [...reasons] }) };
  }

  const checked = new Map();
  const cacheKey = (did, space) => did + '\n' + space;
  const remember = (did, crate) => {
    if (checkTtlMs <= 0) return;
    checked.set(cacheKey(did, crate.space), { crate, expiresAt: now() + checkTtlMs });
    if (checked.size > 10_000) checked.delete(checked.keys().next().value);
  };

  return {
    groupHost: audience => hosts.get(audience),
    groupHosts: () => [...hosts.values()],
    async list(viewer) {
      const result = await admitted(viewer);
      for (const crate of result.crates) remember(viewer.did, crate);
      return result;
    },
    // The same checks as list, for one Space only: a crate is opened without
    // minting a credential for every other crate the viewer can see.
    async check(viewer, space, { fresh = false } = {}) {
      if (!didPattern.test(viewer?.did ?? '') || viewer?.session?.did !== viewer.did) {
        throw new Error('Discovery requires a verified viewer session');
      }
      const key = cacheKey(viewer.did, space);
      const hit = checked.get(key);
      if (!fresh && hit && hit.expiresAt > now()) return { crate: hit.crate, incomplete: false };
      checked.delete(key);
      const { crates, incomplete, reasons } = await admitted(viewer, space);
      if (crates[0]) remember(viewer.did, crates[0]);
      return { crate: crates[0], incomplete, ...(reasons && { reasons }) };
    },
    // Called when this server removes someone or changes a Space's access.
    // Without a did, every viewer's entry for the Space is dropped.
    forget(space, did) {
      if (did) return void checked.delete(cacheKey(did, space));
      for (const key of checked.keys()) if (key.endsWith('\n' + space)) checked.delete(key);
    },
  };
}
