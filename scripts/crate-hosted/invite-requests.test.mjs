import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOAuthStorage } from './oauth-storage.mjs';
import { inviteAcceptance, inviteRequests, inviteTtl, ownedStore, ownerActions } from './owned.mjs';

function memoryBackend() {
  const rows = new Map();
  const id = (p, k, i) => JSON.stringify([p, k, i]);
  return {
    async put(p, k, i, expiresAt, value) { rows.set(id(p, k, i), { p, k, i, expiresAt, value }); },
    async get(p, k, i) { const row = rows.get(id(p, k, i)); return row && row.expiresAt > Date.now() ? row.value : undefined; },
    async del(p, k, i) { rows.delete(id(p, k, i)); },
    async list(p, k) { return [...rows.values()].filter(r => r.p === p && r.k === k).map(r => ({ key: r.i, value: r.value })); },
    async clear(p) { for (const [key, row] of rows) if (row.p === p) rows.delete(key); },
    async prune() {}, async cap() {}, close() {},
  };
}

const owner = { did: 'did:plc:owner' };
const member = { did: 'did:plc:member' };
const guest = { did: 'did:plc:guest' };
const stranger = { did: 'did:plc:stranger' };

async function fixture(kind = 'invite') {
  let clock = Date.UTC(2026, 11, 11);
  const now = () => clock;
  const store = ownedStore(createOAuthStorage(memoryBackend(), Buffer.alloc(32, 7)));
  const calls = [];
  const sessionFor = who => ({
    async fetchHandler(path, init) {
      const body = JSON.parse(init.body);
      calls.push([who.did, path.slice(6), body]);
      if (path.endsWith('createSpace')) return Response.json({ space: 'at:space/did:plc:owner/social.crate.experimental.documents/' + body.skey });
      return Response.json({ uri: 'at://x', cid: 'bafy' });
    },
  });
  const actions = ownerActions({ store, now });
  const invites = inviteAcceptance({ store, now });
  const requests = inviteRequests({ store, now });
  const { space } = await actions.create({ viewer: owner, session: sessionFor(owner), name: 'Club', kind });
  if (kind === 'invite') {
    const { token } = await actions.invite({ viewer: owner, session: sessionFor(owner), space, recipientDid: member.did });
    await invites.accept(member, token);
  }
  const putMembers = () => calls.filter(call => call[1].endsWith('putMembers'));
  return { store, space, actions, invites, requests, sessionFor, putMembers, advance: ms => { clock += ms; } };
}

test('members can ask only when the owner turns it on; asking never touches the PDS', async () => {
  const f = await fixture();
  await assert.rejects(f.requests.request(member, f.space, guest.did), /hasn’t turned on/);
  await assert.rejects(f.requests.setting(member, f.space, true), /owner/);
  await f.requests.setting(owner, f.space, true);
  const before = f.putMembers().length;
  const request = await f.requests.request(member, f.space, guest.did);
  assert.equal(request.status, 'pending');
  assert.equal(request.expiresAt - request.createdAt, inviteTtl);
  await f.requests.request(member, f.space, guest.did);
  assert.equal((await f.requests.list(owner, f.space)).requests.length, 1, 'a repeat request replaces the old one');
  await assert.rejects(f.requests.request(stranger, f.space, guest.did), /Only members/);
  await assert.rejects(f.requests.request(member, f.space, member.did), /someone else/);
  await assert.rejects(f.requests.request(member, f.space, owner.did), /already/);
  assert.equal(f.putMembers().length, before);
  assert.ok(f.putMembers().every(call => call[0] === owner.did));
  await assert.rejects(f.requests.list(stranger, f.space), /Only members/);
});

test('private and community crates take no member requests', async () => {
  const f = await fixture('private');
  await assert.rejects(f.requests.setting(owner, f.space, true), /just for you/);
  await f.store.registry.set(f.space + '|' + member.did, { space: f.space, mode: 'invited', ownerDid: owner.did });
  await assert.rejects(f.requests.request(member, f.space, guest.did), /hasn’t turned on/);
  await f.store.registry.set('at:space/group', { space: 'at:space/group', mode: 'group', name: 'Community' });
  await assert.rejects(f.requests.setting(owner, 'at:space/group', true), /wasn’t found/);
  await assert.rejects(f.requests.request(member, 'at:space/group', guest.did), /wasn’t found/);
});

test('approving runs putMembers with the owner session and gives the requester a DID-bound link', async () => {
  const f = await fixture();
  await f.requests.setting(owner, f.space, true);
  const { id } = await f.requests.request(member, f.space, guest.did);
  await assert.rejects(f.actions.approve({ viewer: member, session: f.sessionFor(member), space: f.space, requestId: id }), /owner/);
  const before = f.putMembers().length;
  const { token } = await f.actions.approve({ viewer: owner, session: f.sessionFor(owner), space: f.space, requestId: id });
  assert.deepEqual(f.putMembers().slice(before), [[owner.did, 'com.atproto.memberspace.putMembers', { space: f.space, members: [{ did: guest.did, read: true, write: true }] }]]);
  const [mine] = (await f.requests.list(member, f.space)).requests;
  assert.deepEqual([mine.status, mine.invite], ['approved', token]);
  assert.equal((await f.invites.view(stranger, token)).status, 'wrong-account');
  assert.equal((await f.invites.view(guest, token)).status, 'ready');
  assert.equal((await f.requests.list(owner, f.space)).requests.length, 0);
  await assert.rejects(f.actions.approve({ viewer: owner, session: f.sessionFor(owner), space: f.space, requestId: id }), /already handled/);
});

test('declining, 14-day expiry, and turning the setting off', async () => {
  const f = await fixture();
  await f.requests.setting(owner, f.space, true);
  const declined = await f.requests.request(member, f.space, guest.did);
  await f.requests.decline(owner, f.space, declined.id);
  assert.equal((await f.requests.list(member, f.space)).requests[0].status, 'declined');
  assert.equal((await f.requests.list(owner, f.space)).requests.length, 0);

  await f.requests.request(member, f.space, stranger.did);
  f.advance(inviteTtl + 1);
  assert.equal((await f.requests.list(member, f.space)).requests.length, 0);

  const approved = await f.requests.request(member, f.space, guest.did);
  await f.actions.approve({ viewer: owner, session: f.sessionFor(owner), space: f.space, requestId: approved.id });
  await f.requests.request(member, f.space, stranger.did);
  await f.requests.setting(owner, f.space, false);
  const { requests, membersCanInvite } = await f.requests.list(member, f.space);
  assert.equal(membersCanInvite, false);
  assert.deepEqual(requests.map(row => row.status), ['approved']);
  assert.ok((await f.store.invitesFor(f.space)).some(invite => invite.recipientDid === guest.did));
  await assert.rejects(f.requests.request(member, f.space, stranger.did), /hasn’t turned on/);
});
