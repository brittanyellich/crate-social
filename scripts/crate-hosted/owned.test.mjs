import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOAuthStorage } from './oauth-storage.mjs';
import { inviteAcceptance, inviteTtl, ownedStore, ownerActions } from './owned.mjs';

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

function fixture() {
  let clock = Date.UTC(2026, 11, 11);
  const now = () => clock;
  const store = ownedStore(createOAuthStorage(memoryBackend(), Buffer.alloc(32, 7)), now);
  const calls = [];
  const session = {
    async fetchHandler(path, init) {
      const body = JSON.parse(init.body);
      calls.push([path.slice(6), body]);
      if (path.endsWith('createSpace')) return Response.json({ space: 'at:space/did:plc:owner/social.crate.experimental.documents/' + body.skey });
      return Response.json({ uri: 'at://x', cid: 'bafy' });
    },
  };
  const changed = [];
  return {
    store, calls, session, now, changed, advance: ms => { clock += ms; },
    actions: ownerActions({ store, now, accessChanged: (space, did) => changed.push([space, did]) }), invites: inviteAcceptance({ store, now }),
  };
}

const owner = { did: 'did:plc:owner' };
const friend = { did: 'did:plc:friend' };
const stranger = { did: 'did:plc:stranger' };

test('an invite makes the invitee a member at once; only that account can accept it, once', async () => {
  const f = fixture();
  const { space } = await f.actions.create({ viewer: owner, session: f.session, name: 'Book club', kind: 'invite' });
  assert.equal(f.calls[0][1].policy.$type, 'com.atproto.memberspace.policy');
  assert.equal(f.calls[0][1].policy.publicRead, false);
  const { token } = await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: friend.did });
  assert.deepEqual(f.calls.at(-1), ['com.atproto.memberspace.putMembers', { space, members: [{ did: friend.did, read: true, write: true }] }]);

  assert.equal((await f.invites.view(stranger, token)).status, 'wrong-account');
  await assert.rejects(f.invites.accept(stranger, token), /different account/);
  assert.equal((await f.invites.view(friend, token)).status, 'ready');
  await f.invites.accept(friend, token);
  assert.equal((await f.invites.view(friend, token)).status, 'accepted');
  assert.equal((await f.invites.view(stranger, token)).status, 'used');
  const entry = await f.store.registry.get(space + '|' + friend.did);
  assert.deepEqual([entry.mode, entry.write, entry.recipientDid], ['invited', true, friend.did]);
  assert.equal((await f.store.invite(token)).id, f.store.hash(token));
  assert.equal(JSON.stringify(await f.store.invitesFor(space)).includes(token), false);
});

test('revoking removes membership right away; expired invites are removed when the owner opens members', async () => {
  const f = fixture();
  const { space } = await f.actions.create({ viewer: owner, session: f.session, name: 'Plans', kind: 'invite' });
  const { token } = await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: friend.did });
  await f.invites.accept(friend, token);
  await f.actions.revoke({ viewer: owner, session: f.session, space, recipientDid: friend.did });
  assert.deepEqual(f.calls.at(-1), ['com.atproto.memberspace.removeMembers', { space, dids: [friend.did] }]);
  assert.equal(await f.store.registry.get(space + '|' + friend.did), undefined);
  assert.equal((await f.invites.view(friend, token)).status, 'expired');
  assert.deepEqual(f.changed.at(-1), [space, friend.did], 'access cache purged for the removed member');

  const second = await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: stranger.did });
  f.advance(inviteTtl + 1);
  await assert.rejects(f.invites.accept(stranger, second.token), /expired/);
  const { expired } = await f.actions.members({ viewer: owner, session: f.session, space });
  assert.deepEqual(expired, [stranger.did]);
  assert.deepEqual(f.changed.at(-1), [space, stranger.did]);
  assert.deepEqual(f.calls.at(-1), ['com.atproto.memberspace.removeMembers', { space, dids: [stranger.did] }]);
});

test('only the owner manages a crate, and private crates take no invites', async () => {
  const f = fixture();
  const { space } = await f.actions.create({ viewer: owner, session: f.session, name: 'Diary', kind: 'private' });
  await assert.rejects(f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: friend.did }), /just for you/);
  await assert.rejects(f.actions.revoke({ viewer: friend, session: f.session, space, recipientDid: owner.did }), /owner/);
});

test('an invitee sees the crate before opening the link, until it is accepted, revoked or expires', async () => {
  const f = fixture();
  const { space } = await f.actions.create({ viewer: owner, session: f.session, name: 'Explorers', kind: 'invite' });
  const { token } = await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: friend.did });
  assert.deepEqual(await f.store.pendingEntries(), [{ space, mode: 'invited', write: true, name: 'Explorers', recipientDid: friend.did, ownerDid: owner.did }]);
  await f.invites.accept(friend, token);
  assert.deepEqual(await f.store.pendingEntries(), []);

  await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: stranger.did });
  await f.actions.revoke({ viewer: owner, session: f.session, space, recipientDid: stranger.did });
  assert.deepEqual(await f.store.pendingEntries(), []);
  await f.actions.invite({ viewer: owner, session: f.session, space, recipientDid: stranger.did });
  f.advance(inviteTtl + 1);
  assert.deepEqual(await f.store.pendingEntries(), []);
});
