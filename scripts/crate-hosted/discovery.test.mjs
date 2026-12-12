import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { createDiscovery, discoveryScope, groupMembershipMethod } from './discovery.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';

const host = { origin: 'https://groups.example', audience: 'did:web:groups.example' };
const groupDid = 'did:plc:group';
const member = 'did:plc:member';
const outsider = 'did:plc:outsider';
const groupSpace = 'at:space/' + groupDid + '/social.crate.experimental.documents/team';
const inviteSpace = 'at:space/did:plc:owner/social.crate.experimental.documents/notes';
const entries = [
  { space: groupSpace, name: 'Team', mode: 'group', host: host.audience, groupDid },
  { space: inviteSpace, name: 'Notes', mode: 'invited', recipientDid: member },
];

function fixture() {
  const access = new Set([groupSpace, inviteSpace]);
  const proven = [];
  let activeMember = true;
  let failHost = false;
  const requests = [];

  const credentials = session => async ref => {
    proven.push([session.did, ref.toString()]);
    if (!access.has(ref.toString())) throw Object.assign(new Error('Refused'), { error: 'UserNotAuthorized' });
  };
  const fetch = async (url, { headers }) => {
    assert.equal(url.origin, host.origin);
    assert.equal(url.pathname, '/xrpc/' + groupMembershipMethod);
    assert.equal(headers.Authorization, 'Bearer fixture-service-jwt');
    requests.push(url.searchParams.toString());
    if (failHost) return new Response(null, { status: 502 });
    if (!url.searchParams.has('cursor')) return Response.json({ groups: [], cursor: 'page-2' });
    const groups = activeMember && url.searchParams.get('actor') === member ? [{ did: groupDid }] : [];
    return Response.json({ groups });
  };
  const viewer = did => ({
    did,
    session: {
      did,
      async fetchHandler(path) {
        const rpc = new URL(path, 'https://pds.example');
        assert.equal(rpc.pathname, '/xrpc/com.atproto.server.getServiceAuth');
        assert.equal(rpc.searchParams.get('aud'), host.audience + '#atgrp');
        assert.equal(rpc.searchParams.get('lxm'), groupMembershipMethod);
        return Response.json({ token: 'fixture-service-jwt' });
      },
    },
  });

  return {
    discovery: createDiscovery({ entries, groupHosts: [host], credentials, fetch }),
    viewer, access, proven, requests,
    removeGroup: () => { activeMember = false; },
    failHost: () => { failHost = true; },
  };
}

test('Group Host membership and named invite both require fresh Space access', async () => {
  const f = fixture();
  const result = await f.discovery.list(f.viewer(member));
  assert.deepEqual(result, { crates: [
    { space: groupSpace, name: 'Team', mode: 'group' },
    { space: inviteSpace, name: 'Notes', mode: 'invited' },
  ], incomplete: false });
  assert.deepEqual(f.proven.toSorted(), [[member, groupSpace], [member, inviteSpace]].toSorted());
  assert.ok(f.requests.some(query => new URLSearchParams(query).get('cursor') === 'page-2'));

  f.proven.length = 0;
  assert.deepEqual(await f.discovery.list(f.viewer(outsider)), { crates: [], incomplete: false });
  assert.deepEqual(f.proven, []);
  f.access.delete(inviteSpace);
  assert.deepEqual((await f.discovery.list(f.viewer(member))).crates.map(crate => crate.space), [groupSpace]);
  f.removeGroup();
  assert.deepEqual(await f.discovery.list(f.viewer(member)), { crates: [], incomplete: false });
});

test('Group Host failure hides group candidates while leaving independently authorized invites', async () => {
  const f = fixture();
  f.failHost();
  const result = await f.discovery.list(f.viewer(member));
  assert.deepEqual(result, {
    crates: [{ space: inviteSpace, name: 'Notes', mode: 'invited' }], incomplete: true, reasons: ['group-host:host'],
  });
  await assert.rejects(f.discovery.list({ ...f.viewer(member), did: outsider }), /verified viewer/);
  assert.ok(discoveryScope([host]).includes('aud=did%3Aweb%3Agroups.example%23atgrp'));
  assert.ok(!discoveryScope([host]).includes(member));
  assert.throws(() => createDiscovery({
    entries: [{ ...entries[0], groupDid: outsider }], groupHosts: [host],
  }), /group authority/);
});

test('HTTP discovery returns an authorized result only with a server-side viewer', async () => {
  const f = fixture();
  const app = express();
  app.use(discoveryRoutes({
    viewer: async req => req.headers.cookie === 'fixture=member' ? f.viewer(member) : undefined,
    discovery: f.discovery,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/crates?did=' + member;
    const anonymous = await fetch(endpoint, { headers: { Authorization: 'Bearer fake' } });
    assert.equal(anonymous.status, 401);
    const response = await fetch(endpoint, { headers: { Cookie: 'fixture=member' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await response.json()).crates.length, 2);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('owned crates list only for their owner, accepted invites only for their invitee, both still checked live', async () => {
  const space = 'at:space/did:plc:owner/social.crate.experimental.documents/book-club-0a1b2c3d4e';
  const live = new Set([space]);
  const discovery = createDiscovery({
    entries: [], groupHosts: [],
    registry: async () => [
      { space, mode: 'owned', kind: 'invite', name: 'Book club', ownerDid: 'did:plc:owner' },
      { space, mode: 'invited', write: true, name: 'Book club', recipientDid: 'did:plc:friend', ownerDid: 'did:plc:owner' },
      { space, mode: 'owned', name: 'Forged', ownerDid: 'did:plc:someone-else' },
    ],
    credentials: () => async ref => {
      if (!live.has(ref.toString())) throw Object.assign(new Error('denied'), { error: 'NotAuthorized' });
      return 'token';
    },
  });
  const as = did => discovery.list({ did, session: { did } });
  assert.deepEqual((await as('did:plc:owner')).crates, [{ space, name: 'Book club', mode: 'owned', kind: 'invite' }]);
  assert.deepEqual((await as('did:plc:friend')).crates, [{ space, name: 'Book club', mode: 'invited', write: true }]);
  assert.deepEqual((await as('did:plc:stranger')).crates, []);
  live.clear();
  assert.deepEqual((await as('did:plc:friend')).crates, []);
});

test('listing mints credentials in parallel; check mints only for the crate opened, with the same rules', async () => {
  const owner = 'did:plc:owner';
  const spaces = Array.from({ length: 6 }, (_, i) => 'at:space/' + owner + '/social.crate.experimental.documents/c' + i);
  const minted = [];
  let inFlight = 0;
  let peak = 0;
  const live = new Set(spaces);
  const discovery = createDiscovery({
    entries: [], groupHosts: [],
    registry: async () => spaces.map((space, i) => ({ space, mode: 'owned', kind: 'invite', name: 'Crate ' + i, ownerDid: owner })),
    credentials: () => async ref => {
      minted.push(ref.toString());
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      if (!live.has(ref.toString())) throw Object.assign(new Error('denied'), { error: 'NotAuthorized' });
    },
  });
  const as = did => ({ did, session: { did } });
  assert.deepEqual((await discovery.list(as(owner))).crates.map(crate => crate.space), spaces);
  assert.ok(peak > 1, 'credential mints overlap');
  minted.length = 0;
  assert.deepEqual(await discovery.check(as(owner), spaces[2]), {
    crate: { space: spaces[2], name: 'Crate 2', mode: 'owned', kind: 'invite' }, incomplete: false,
  });
  assert.deepEqual(minted, [spaces[2]]);
  assert.equal((await discovery.check(as('did:plc:someone-else'), spaces[0])).crate, undefined);
  live.delete(spaces[2]);
  assert.equal((await discovery.check(as(owner), spaces[2])).crate, undefined);
  await assert.rejects(discovery.check({ did: owner, session: { did: 'did:plc:other' } }, spaces[0]), /verified viewer/);
});
