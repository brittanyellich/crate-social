import assert from 'node:assert/strict';
import test from 'node:test';
import { Secp256k1Keypair } from '@atproto/crypto';
import { blocksToCarFile, MemoryBlockstore, Repo } from '@atproto/repo';
import { agentBinding, agentFields, agentLister, agentTtl, agentVerifier } from './agents.mjs';

const collection = 'link.ident.endorsement';
const agent = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const alice = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const bob = 'did:plc:cccccccccccccccccccccccc';
const keys = { [alice]: await Secp256k1Keypair.create(), [bob]: await Secp256k1Keypair.create() };

async function repoCar(owner, records, key = keys[owner]) {
  const storage = new MemoryBlockstore();
  const commit = await Repo.formatInitCommit(storage, owner, key, records.map(([rkey, record]) => ({ action: 'create', collection, rkey, record })));
  return blocksToCarFile(commit.cid, commit.newBlocks);
}

// A fake network: DID documents on plc.directory, repos on per-principal PDSes.
function network({ declares = [alice], endorsements = { [alice]: agent }, unreachable = [], tamper = [], wrongKey = [] } = {}) {
  const reads = [];
  const state = { declares, endorsements };
  const pdsOf = did => 'https://pds-' + did.slice(-4) + '.example';
  const read = async (value, format = 'json') => {
    const url = new URL(value);
    reads.push(url.href);
    if (url.origin === 'https://plc.directory') {
      const did = url.pathname.slice(1);
      if (did === agent) return { id: agent, alsoKnownAs: ['at://agent.example', ...state.declares.map(p => 'https://ident.link/agent-of/' + p)] };
      return {
        id: did,
        verificationMethod: [{ id: did + '#atproto', type: 'Multikey', controller: did, publicKeyMultibase: keys[did].did().slice(8) }],
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pdsOf(did) }],
      };
    }
    if (url.pathname === '/xrpc/com.atproto.repo.listRecords') return { records: (state.listed ?? []).map(([rkey, agentField]) => ({ uri: 'at://' + url.searchParams.get('repo') + '/' + collection + '/' + rkey, value: { $type: collection, agent: agentField } })) };
    const owner = url.searchParams.get('did');
    assert.equal(url.origin, pdsOf(owner));
    assert.equal(url.pathname, '/xrpc/com.atproto.sync.getRecord');
    assert.equal(format, 'car');
    if (unreachable.includes(owner)) throw new Error('offline');
    const named = state.endorsements[owner];
    if (!named) throw Object.assign(new Error('RecordNotFound'), { status: 404 });
    const car = await repoCar(owner, [[agent, { $type: collection, agent: named }]], wrongKey.includes(owner) ? await Secp256k1Keypair.create() : keys[owner]);
    if (tamper.includes(owner)) car[car.length - 1] ^= 1;
    return car;
  };
  return { read, reads, state };
}

const verifier = (net, extra = {}) => agentVerifier({
  read: net.read, handleOf: async did => ({ [alice]: 'alice.example', [bob]: 'bob.example' })[did],
  profile: async did => ({ avatar: 'https://cdn.example/' + did }), ...extra,
});

test('two-way verified account is an agent of its principal', async () => {
  assert.deepEqual(await verifier(network())(agent), {
    agent: true, principals: [{ did: alice, handle: 'alice.example', avatar: 'https://cdn.example/' + alice }],
  });
});

test('declaration only is not an agent', async () => {
  assert.deepEqual(await verifier(network({ endorsements: {} }))(agent), { agent: false });
});

test('endorsement only is not an agent', async () => {
  assert.deepEqual(await verifier(network({ declares: [] }))(agent), { agent: false });
});

test('an endorsement naming another agent is not a match', async () => {
  assert.deepEqual(await verifier(network({ endorsements: { [alice]: 'did:plc:dddddddddddddddddddddddd' } }))(agent), { agent: false });
});

test('a tampered or wrongly signed proof is not an agent', async () => {
  assert.deepEqual(await verifier(network({ tamper: [alice] }))(agent), { agent: false });
  assert.deepEqual(await verifier(network({ wrongKey: [alice] }))(agent), { agent: false });
});

test('an unreachable principal is not an agent', async () => {
  assert.deepEqual(await verifier(network({ unreachable: [alice] }))(agent), { agent: false });
});

test('only confirmed principals are listed; duplicate declarations count once', async () => {
  const result = await verifier(network({ declares: [alice, alice, bob] }))(agent);
  assert.deepEqual(result.principals.map(p => p.did), [alice]);
});

test('cache hits avoid refetching, and a removed endorsement drops after expiry', async () => {
  let clock = 0;
  const net = network();
  const verify = verifier(net, { now: () => clock });
  assert.equal((await verify(agent)).agent, true);
  const count = net.reads.length;
  clock += agentTtl.confirmed - 1;
  assert.equal((await verify(agent)).agent, true);
  assert.equal(net.reads.length, count);
  net.state.endorsements = {};
  clock += 2;
  assert.deepEqual(await verify(agent), { agent: false });
  assert.ok(net.reads.length > count);
});

test('the cache stays bounded', async () => {
  const net = network({ declares: [] });
  const verify = verifier(net, { maxEntries: 2 });
  for (const letter of 'defg') await verify('did:plc:' + letter.repeat(24));
  const count = net.reads.length;
  await verify('did:plc:' + 'd'.repeat(24));
  assert.equal(net.reads.length, count + 1);
});

test('person payloads carry an agent field only for confirmed agents', async () => {
  const fields = agentFields(verifier(network({ declares: [alice, bob], endorsements: { [alice]: agent, [bob]: agent } })));
  assert.deepEqual((await fields(agent)).agent.principals.map(p => p.handle), ['alice.example', 'bob.example']);
  assert.deepEqual(await fields(alice), {});
  assert.deepEqual(await agentFields(async () => { throw new Error('boom'); })(agent), {});
});

test('a principal lists only agents bound both ways to them', async () => {
  const net = network();
  net.state.listed = [[agent, agent], ['did:plc:eeeeeeeeeeeeeeeeeeeeeeee', 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee'], [agent, 'did:plc:ffffffffffffffffffffffff']];
  const verify = verifier(net);
  assert.deepEqual(await agentLister({ read: net.read, verifyAgent: verify })(alice), [agent]);
  assert.deepEqual(await agentLister({ read: net.read, verifyAgent: verify })(bob), [], 'someone else’s agent is not listed');
  assert.equal(await agentBinding(verify)(bob, agent), false);
  assert.equal(await agentBinding(verify)(alice, agent, { fresh: true }), true);
});
