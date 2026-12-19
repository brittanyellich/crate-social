import assert from 'node:assert/strict';
import test from 'node:test';
import { crateControls } from './crate-controls.mjs';
import { inviteRequests } from './owned.mjs';

const space = 'at:space/did:plc:owner/social.crate.experimental.documents/team';
const owner = { did: 'did:plc:owner' }, ownerAgent = { did: 'did:plc:otto' }, member = { did: 'did:plc:member' }, memberAgent = { did: 'did:plc:mbot' }, outsider = { did: 'did:plc:outsider' };

function setup({ kind = 'invite', linked = [], existing = [] } = {}) {
  const rows = new Map([
    [space, { space, mode: 'owned', kind, name: 'Team', ownerDid: owner.did }],
    [space + '|' + member.did, { space, mode: 'invited', recipientDid: member.did, ownerDid: owner.did }],
  ]);
  const pending = [
    { id: 'r1', space, kind: 'person', status: 'pending', requesterDid: member.did, recipientDid: 'did:plc:friend', expiresAt: Date.now() + 1e6 },
    { id: 'r2', space, kind: 'agent', status: 'pending', requesterDid: memberAgent.did, recipientDid: memberAgent.did, expiresAt: Date.now() + 1e6 },
  ];
  const store = {
    registry: { get: async key => rows.get(key) },
    requestsFor: async () => pending,
  };
  const agents = { [owner.did]: [ownerAgent.did, ...linked], [member.did]: [memberAgent.did] };
  const isAgentOf = async (human, agent) => (agents[human] ?? []).includes(agent);
  const invites = { pending: async () => [...existing, { recipientDid: member.did, accepted: true }] };
  const handles = { didOf: async handle => handle === 'friend.test' ? 'did:plc:friend' : undefined };
  return crateControls({ origin: 'https://crate.test', store, invites, requests: inviteRequests({ store, isAgentOf }), handles, isAgentOf });
}

const changes = [
  ['prepare_agent_access', { space, did: ownerAgent.did }],
  ['invite_member', { space, handle: 'friend.test' }],
  ['remove_member', { space, did: member.did }],
  ['approve_request', { space, request: 'r1' }],
  ['approve_request', { space, request: 'r2' }],
];

test('only the owner and the owner’s own agents can read members or prepare changes', async () => {
  const controls = setup();
  for (const caller of [member, memberAgent, outsider]) {
    await assert.rejects(controls.run(caller, 'list_members', { space }), { status: 403, code: 'not_owner' });
    for (const [operation, args] of changes) await assert.rejects(controls.run(caller, operation, args), { status: 403, code: 'not_owner' });
  }
  for (const caller of [owner, ownerAgent]) {
    assert.equal((await controls.run(caller, 'list_members', { space })).members.length, 1);
    assert.equal((await controls.run(caller, 'list_access_requests', { space })).role, 'owner');
  }
  assert.equal((await controls.run(member, 'list_access_requests', { space })).role, 'member');
  await assert.rejects(controls.run(outsider, 'list_access_requests', { space }), { status: 403 });
});

test('changes never apply directly: they return an owner approval link, so an agent can’t approve itself', async () => {
  const controls = setup();
  for (const caller of [owner, ownerAgent]) for (const [operation, args] of changes) {
    const result = await controls.run(caller, operation, args);
    assert.equal(result.status, 'needs_owner_approval');
    const link = new URL(result.approvalUrl);
    assert.equal(link.origin + link.pathname, 'https://crate.test/app/');
    assert.ok(link.searchParams.get('approve'));
  }
  const agentJoin = new URL((await controls.run(ownerAgent, 'approve_request', { space, request: 'r2' })).approvalUrl);
  assert.equal(agentJoin.searchParams.get('approve'), 'approve');
  assert.equal(agentJoin.searchParams.get('request'), 'r2');
  assert.equal(agentJoin.searchParams.get('did'), memberAgent.did);
  const invite = await controls.run(ownerAgent, 'invite_member', { space, handle: 'friend.test' });
  assert.equal(new URL(invite.approvalUrl).searchParams.get('did'), 'did:plc:friend');
  assert.match(invite.summary, /read and write/);
  await assert.rejects(controls.run(owner, 'remove_member', { space, did: owner.did }), { code: 'owner' });
  await assert.rejects(controls.run(owner, 'invite_member', { space, handle: 'nobody.test' }), { code: 'unknown_handle' });
  await assert.rejects(controls.run(owner, 'approve_request', { space, request: 'gone' }), { code: 'request' });
  const created = new URL((await controls.run(outsider, 'create_crate', { name: ' Plans ', kind: 'invite' })).approvalUrl);
  assert.deepEqual([...created.searchParams], [['approve', 'create'], ['name', 'Plans'], ['kind', 'invite']]);
  await assert.rejects(controls.run(outsider, 'create_crate', { name: 'x', kind: 'public' }), { code: 'kind' });
});

test('access snapshot retains roster authorization and only the viewer’s invitation status', async () => {
  const rows = [{ recipientDid: member.did, accepted: true, expired: false }];
  const controls = crateControls({
    store: { registry: { get: async () => ({ mode: 'owned', ownerDid: owner.did }) } },
    invites: { pending: async () => rows },
    isAgentOf: async (_, did) => did === ownerAgent.did,
  });
  await assert.rejects(controls.ownInvitation(member, space), e => e.status === 403);
  assert.equal(await controls.ownInvitation(ownerAgent, space), 'unknown');
  const mine = { recipientDid: ownerAgent.did, accepted: false, expired: false };
  rows.push(mine);
  assert.equal(await controls.ownInvitation(ownerAgent, space), 'pending');
  mine.expired = true;
  assert.equal(await controls.ownInvitation(ownerAgent, space), 'expired');
  mine.expired = false;
  mine.accepted = true;
  assert.equal(await controls.ownInvitation(ownerAgent, space), 'accepted');
  rows.push({ ...mine, accepted: false });
  assert.equal(await controls.ownInvitation(ownerAgent, space), 'unknown');
});

test('a reassigned handle invalidates the owner review even while display resolution is cached', async () => {
  const { handleResolver } = await import('./handles.mjs');
  const { checkInviteRecipient } = await import('./hosted-router.mjs');
  let did = 'did:plc:original';
  const handles = handleResolver({
    txt: async () => [['did=' + did]],
    fetch: async () => Response.json({ alsoKnownAs: ['at://friend.test'] }),
  });
  await checkInviteRecipient(handles, 'friend.test', did);
  did = 'did:plc:replacement';
  assert.equal(await handles.didOf('friend.test'), 'did:plc:original');
  await assert.rejects(checkInviteRecipient(handles, 'friend.test', 'did:plc:original'), /reviewed account/);
  await assert.rejects(checkInviteRecipient(handles, 'friend.test', ''), /reviewed account/);
});

test('agent onboarding selects one linked DID and one shared crate', async () => {
  const did = 'did:plc:eve';
  const prepare = controls => controls.run(ownerAgent, 'prepare_agent_access', { space, did });
  const linked = [did];
  const result = await prepare(setup({ linked }));
  assert.deepEqual(Object.fromEntries(new URL(result.approvalUrl).searchParams), { approve: 'add_agent', space, did });
  await assert.rejects(prepare(setup()), { code: 'unverified_agent' });
  await assert.rejects(prepare(setup({ linked, kind: 'private' })), { code: 'private_crate' });
  await assert.rejects(prepare(setup({ linked, existing: [{ recipientDid: did, expired: false }] })), { code: 'review_existing' });
  for (const recipient of [member, memberAgent]) {
    await assert.rejects(setup({ linked: [recipient.did] }).run(owner, 'prepare_agent_access',
      { space, did: recipient.did }), { code: 'review_existing' });
  }
});
