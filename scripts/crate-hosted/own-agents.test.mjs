import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOAuthStorage } from './oauth-storage.mjs';
import { autoApprovesAgents, inviteAcceptance, inviteRequests, ownedStore, ownerActions } from './owned.mjs';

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
const ownerBot = 'did:plc:ownerbot';
const memberBot = 'did:plc:memberbot';
const strangerBot = 'did:plc:strangerbot';
const oneWay = 'did:plc:oneway';

async function fixture(kind = 'invite') {
  const bindings = new Map([[ownerBot, owner.did], [memberBot, member.did], [strangerBot, 'did:plc:stranger']]);
  const checks = [];
  const isAgentOf = async (principal, agent, options) => { checks.push([principal, agent, options?.fresh === true]); return bindings.get(agent) === principal; };
  const store = ownedStore(createOAuthStorage(memoryBackend(), Buffer.alloc(32, 7)));
  const calls = [];
  const sessionFor = who => ({
    async fetchHandler(path, init) {
      const body = JSON.parse(init.body);
      calls.push([who.did, path.slice(6), body]);
      if (path.endsWith('createSpace')) return Response.json({ space: 'at:space/did:plc:owner/social.crate.experimental.documents/' + body.skey });
      return Response.json({});
    },
  });
  const actions = ownerActions({ store, isAgentOf });
  const invites = inviteAcceptance({ store });
  const requests = inviteRequests({ store, isAgentOf });
  const { space } = await actions.create({ viewer: owner, session: sessionFor(owner), name: 'Club', kind });
  if (kind === 'invite') await invites.accept(member, (await actions.invite({ viewer: owner, session: sessionFor(owner), space, recipientDid: member.did })).token);
  const putMembers = () => calls.filter(call => call[1].endsWith('putMembers'));
  return { store, space, actions, invites, requests, sessionFor, putMembers, calls, bindings, checks };
}

test('owners add only their own two-way verified agents, directly, with a fresh check', async () => {
  const f = await fixture();
  const session = f.sessionFor(owner);
  for (const did of [oneWay, strangerBot, memberBot]) {
    await assert.rejects(f.actions.addAgent({ viewer: owner, session, space: f.space, agentDid: did }), /verified as your agent/);
  }
  const before = f.putMembers().length;
  const result = await f.actions.addAgent({ viewer: owner, session, space: f.space, agentDid: ownerBot });
  assert.deepEqual(result.added, [{ agentDid: ownerBot, forDid: owner.did }]);
  assert.equal(f.putMembers().length, before + 1);
  assert.ok(f.checks.some(([p, a, fresh]) => p === owner.did && a === ownerBot && fresh));
  const entry = await f.store.registry.get(f.space + '|' + ownerBot);
  assert.equal(entry.mode, 'invited');
  assert.equal(entry.agentOf, owner.did);
  assert.ok((await f.invites.pending(f.space)).some(row => row.recipientDid === ownerBot && row.accepted));
});

test('private crates cannot take agents', async () => {
  const f = await fixture('private');
  await assert.rejects(f.actions.addAgent({ viewer: owner, session: f.sessionFor(owner), space: f.space, agentDid: ownerBot }), /just for you/);
});

test('members ask for their own agent without member invites, and never touch membership', async () => {
  const f = await fixture();
  assert.equal(autoApprovesAgents(await f.store.registry.get(f.space)), true, 'on by default');
  const before = f.calls.length;
  await assert.rejects(f.requests.requestAgent(member, f.space, ownerBot), /verified as your agent/);
  await assert.rejects(f.requests.requestAgent(member, f.space, oneWay), /verified as your agent/);
  await assert.rejects(f.requests.requestAgent({ did: 'did:plc:stranger' }, f.space, strangerBot), /Only members/);
  const request = await f.requests.requestAgent(member, f.space, memberBot);
  assert.equal(request.kind, 'agent');
  assert.equal(f.calls.length, before, 'members never call the PDS');
  await f.requests.setting(owner, f.space, false);
  assert.equal((await f.requests.list(owner, f.space)).requests.length, 1, 'turning member invites off keeps agent requests');
  assert.equal((await f.requests.list(member, f.space)).requests[0].status, 'pending');
});

test('batch approval re-verifies each binding and skips a broken one', async () => {
  const f = await fixture();
  const second = { did: 'did:plc:second' };
  await f.invites.accept(second, (await f.actions.invite({ viewer: owner, session: f.sessionFor(owner), space: f.space, recipientDid: second.did })).token);
  f.bindings.set('did:plc:secondbot', second.did);
  await f.requests.requestAgent(member, f.space, memberBot);
  await f.requests.requestAgent(second, f.space, 'did:plc:secondbot');
  f.bindings.delete('did:plc:secondbot');
  const before = f.putMembers().length;
  const result = await f.actions.approveAgents({ viewer: owner, session: f.sessionFor(owner), space: f.space });
  assert.deepEqual(result.added, [{ agentDid: memberBot, forDid: member.did }]);
  assert.deepEqual(result.skipped, [{ agentDid: 'did:plc:secondbot', forDid: second.did }]);
  assert.equal(f.putMembers().length, before + 1);
  assert.deepEqual(f.putMembers().at(-1)[2].members.map(m => m.did), [memberBot]);
  const view = await f.requests.list(owner, f.space);
  assert.deepEqual(view.added.map(row => row.recipientDid), [memberBot]);
  assert.deepEqual(view.requests.map(row => [row.recipientDid, row.status]), [['did:plc:secondbot', 'unverified']]);
  await assert.rejects(f.actions.approveAgents({ viewer: member, session: f.sessionFor(member), space: f.space }), /owner/);
});

test('with auto-approve off, an agent request is approved on its own', async () => {
  const f = await fixture();
  await f.requests.agentSetting(owner, f.space, false);
  assert.equal((await f.requests.list(owner, f.space)).autoApproveAgents, false);
  await assert.rejects(f.requests.agentSetting(member, f.space, true), /owner/);
  const request = await f.requests.requestAgent(member, f.space, memberBot);
  const result = await f.actions.approve({ viewer: owner, session: f.sessionFor(owner), space: f.space, requestId: request.id });
  assert.deepEqual(result.added.map(row => row.agentDid), [memberBot]);
  assert.equal(result.token, undefined, 'agents join without an invite link');
});

test('the owner can undo an added agent', async () => {
  const f = await fixture();
  await f.actions.addAgent({ viewer: owner, session: f.sessionFor(owner), space: f.space, agentDid: ownerBot });
  const id = (await f.requests.list(owner, f.space)).added[0].id;
  await f.actions.revoke({ viewer: owner, session: f.sessionFor(owner), space: f.space, recipientDid: ownerBot });
  assert.deepEqual(f.calls.at(-1).slice(1), ['com.atproto.memberspace.removeMembers', { space: f.space, dids: [ownerBot] }]);
  assert.equal(await f.store.registry.get(f.space + '|' + ownerBot), undefined);
  await f.requests.dismiss(owner, f.space, id);
  assert.equal((await f.requests.list(owner, f.space)).added.length, 0);
});

test('one reviewed request cannot grant a second pending agent access', async () => {
  const f = await fixture();
  const session = f.sessionFor(owner);
  const second = { did: 'did:plc:second' };
  await f.invites.accept(second, (await f.actions.invite({ viewer: owner, session, space: f.space, recipientDid: second.did })).token);
  f.bindings.set('did:plc:secondbot', second.did);
  const request = await f.requests.requestAgent(member, f.space, memberBot);
  const later = await f.requests.requestAgent(second, f.space, 'did:plc:secondbot');
  const before = f.putMembers().length;
  const args = { viewer: owner, session, space: f.space, requestId: request.id, recipientDid: memberBot };
  await assert.rejects(f.actions.approve({ ...args, recipientDid: later.recipientDid }), /reviewed account/);
  assert.equal(f.putMembers().length, before);
  await f.actions.approve(args);
  assert.equal(f.putMembers().length, before + 1);
  assert.deepEqual(f.putMembers().at(-1)[2].members, [{ did: memberBot, read: true, write: true }]);
  assert.equal((await f.store.requestsFor(f.space)).find(row => row.id === later.id).status, 'pending');
  await assert.rejects(f.actions.approve(args), /already handled/);
  assert.equal(f.putMembers().length, before + 1);
});
