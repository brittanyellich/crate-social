import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientScope, createDiscovery, discoveryScope } from './discovery.mjs';
import { createHostedWorkspace } from './workspace.mjs';
import { vaultStore } from './vaults.mjs';

const owner = 'did:plc:owner';
const outsider = 'did:plc:outsider';
const crateSpace = 'at:space/' + owner + '/social.crate.experimental.documents/notes';
const vault = 'at:space/' + owner + '/ink.fieldnotes.vault/crate-3d23e7e9';
const collection = 'social.crate.experimental.document';
const rkey = '3mbyjror2u222';
const docUri = [crateSpace, owner, collection, rkey].join('/');
const value = { $type: collection, path: 'plan.md', markdown: '# Plan', createdAt: '2026-12-10T12:00:00Z' };

function memoryStorage() {
  const rows = new Map();
  return {
    rows,
    scoped: (partition, kind) => {
      const key = id => [partition, kind, id].join('\0');
      return {
        async get(id) { return structuredClone(rows.get(key(id))); },
        async set(id, row) { rows.set(key(id), structuredClone(row)); },
        async del(id) { rows.delete(key(id)); },
        async list() { return [...rows].filter(([k]) => k.startsWith(key(''))).map(([k, row]) => ({ key: k.slice(key('').length), value: structuredClone(row) })); },
      };
    },
  };
}

const viewer = did => ({ did, session: { did } });
const minted = [];
const credentials = () => async ref => {
  minted.push(ref.toString());
  if (ref.toString() !== crateSpace) throw Object.assign(new Error('Refused'), { error: 'UserNotAuthorized' });
};
const entries = [{ space: crateSpace, name: 'Notes', mode: 'owned', ownerDid: owner }];
const reader = () => ({
  async *writers() { yield { repo: owner }; },
  async listRecords(options) { return { body: { records: options.repo === owner ? [{ collection, rkey, cid: 'bafy', value }] : [] } }; },
  async getRecord() { return { body: { uri: docUri, cid: 'bafy', value } }; },
});
const handleOf = async did => did;

async function snapshot(discovery, did) {
  const workspace = createHostedWorkspace({ discovery, reader, handleOf });
  const who = viewer(did);
  const run = (operation, args) => workspace.run(who, operation, args).catch(error => ({ status: error.status, code: error.code }));
  return {
    list: await discovery.list(who),
    check: await discovery.check(who, crateSpace),
    crates: await run('list_crates', {}),
    documents: await run('list_documents', { space: crateSpace }),
    record: await run('get_record', { space: crateSpace, uri: docUri }),
    search: await run('search_crate', { space: crateSpace, query: 'Plan' }),
  };
}

test('a plain Crate space lists and reads exactly as on main, with or without opted-in vaults', async () => {
  const main = createDiscovery({ entries, groupHosts: [], credentials });
  const storage = memoryStorage();
  const vaults = vaultStore(storage);
  const branch = createDiscovery({ entries, groupHosts: [], credentials, vaults: vaults.entries });
  for (const did of [owner, outsider]) {
    const before = JSON.stringify(await snapshot(main, did));
    assert.equal(JSON.stringify(await snapshot(branch, did)), before);
    await vaults.enable(viewer(owner), { space: vault, name: 'My vault' });
    const after = await snapshot(branch, did);
    if (did === outsider) assert.equal(JSON.stringify(after), before);
    else {
      const crates = after.crates.crates.filter(crate => crate.mode !== 'vault');
      assert.equal(JSON.stringify({ ...after, list: { ...after.list, crates }, crates: { ...after.crates, crates } }), before);
    }
    await vaults.disable(viewer(owner), { space: vault });
  }
  assert.equal(storage.rows.size, 0);
  assert.ok(!minted.includes(vault), 'no credential is minted for a vault');
  assert.equal(discoveryScope([]), 'atproto space:social.crate.experimental.documents?authority=*&collection=social.crate.experimental.document&action=read&action=create&action=update&action=delete');
  assert.ok(!clientScope([]).includes('fieldnotes'));
});

test('only the vault owner can switch it on, and only they see it, read-only', async () => {
  const storage = memoryStorage();
  const vaults = vaultStore(storage);
  const discovery = createDiscovery({ entries, groupHosts: [], credentials, vaults: vaults.entries });
  assert.deepEqual((await discovery.list(viewer(owner))).crates.map(crate => crate.mode), ['owned']);

  await assert.rejects(vaults.enable(viewer(outsider), { space: vault, name: 'Mine' }), { status: 403, code: 'not_owner' });
  await assert.rejects(vaults.disable(viewer(outsider), { space: vault }), { status: 403 });
  await assert.rejects(vaults.enable(viewer(owner), { space: crateSpace, name: 'X' }), { code: 'not_vault' });
  await assert.rejects(vaults.enable(viewer(owner), { space: 'nope', name: 'X' }), { code: 'bad_space' });
  await assert.rejects(vaults.enable(viewer(owner), { space: vault, name: ' ' }), { code: 'name' });
  assert.equal(storage.rows.size, 0);

  await vaults.enable(viewer(owner), { space: vault, name: 'My vault' });
  const listed = await discovery.list(viewer(owner));
  assert.deepEqual(listed, { crates: [
    { space: crateSpace, name: 'Notes', mode: 'owned' },
    { space: vault, name: 'My vault', mode: 'vault', format: 'fieldnotes', readOnly: true },
  ], incomplete: false });
  assert.deepEqual(await discovery.list(viewer(outsider)), { crates: [], incomplete: false });
  assert.equal((await discovery.check(viewer(outsider), vault)).crate, undefined);

  const workspace = createHostedWorkspace({ discovery, reader() { throw new Error('vaults are never read'); }, handleOf });
  const inVault = [vault, owner, collection, rkey].join('/');
  for (const [operation, args] of [
    ['list_documents', {}], ['search_crate', { query: 'x' }], ['get_record', { uri: inVault }], ['add_record', { path: 'a.md', markdown: 'x' }],
    ['update_record', { uri: inVault, markdown: 'x' }], ['delete_record', { uri: inVault, expectedCid: 'c' }],
    ['hide_record', { uri: inVault }],
  ]) {
    await assert.rejects(workspace.run(viewer(owner), operation, { space: vault, ...args }), { status: 409, code: 'vault_not_supported' });
  }
  await assert.rejects(workspace.run(viewer(outsider), 'list_documents', { space: vault }), { status: 403 });
  assert.deepEqual(await workspace.inspectAccess(viewer(owner), vault), { listing: 'unknown', writeReported: false });

  await vaults.disable(viewer(owner), { space: vault });
  assert.deepEqual((await discovery.list(viewer(owner))).crates.map(crate => crate.space), [crateSpace]);
});

test('a malformed vault row hides only itself and flags the listing incomplete', async () => {
  const discovery = createDiscovery({ entries, groupHosts: [], credentials, vaults: async () => [
    { space: 'at:space/' + outsider + '/ink.fieldnotes.vault/x', name: 'Stolen', mode: 'vault', ownerDid: owner },
  ] });
  assert.deepEqual(await discovery.list(viewer(owner)), { crates: [{ space: crateSpace, name: 'Notes', mode: 'owned' }], incomplete: true });
});

test('a bad vault row marks only its owner’s listing incomplete', async () => {
  const storage = memoryStorage();
  const vaults = vaultStore(storage);
  const discovery = createDiscovery({ entries, groupHosts: [], credentials, vaults: vaults.entries });
  const outsiderVault = 'at:space/' + outsider + '/ink.fieldnotes.vault/theirs';
  await storage.scoped('registry', 'vaultOwner').set(outsider, { ownerDid: outsider, vaults: { [outsiderVault]: { space: outsiderVault, name: '', mode: 'vault', ownerDid: outsider } } });
  await storage.scoped('registry', 'vault').set('at:space/' + outsider + '/ink.fieldnotes.vault/old', { space: 'nonsense' });
  await storage.scoped('registry', 'vault').set('not a space', { space: 'nonsense' });
  assert.deepEqual(await discovery.list(viewer(owner)), { crates: [{ space: crateSpace, name: 'Notes', mode: 'owned' }], incomplete: false });
  assert.deepEqual(await discovery.list(viewer(outsider)), { crates: [], incomplete: true });
});

test('vault rows are read per owner, with the older per-space layout still honoured', async () => {
  const storage = memoryStorage();
  const vaults = vaultStore(storage);
  const discovery = createDiscovery({ entries, groupHosts: [], credentials, vaults: vaults.entries });
  const older = storage.scoped('registry', 'vault');
  const otherVault = 'at:space/' + outsider + '/ink.fieldnotes.vault/theirs';
  await older.set(vault, { space: vault, name: 'Old vault', mode: 'vault', ownerDid: owner });
  await older.set(otherVault, { space: otherVault, name: 'Theirs', mode: 'vault', ownerDid: outsider });
  const listed = { space: vault, name: 'Old vault', mode: 'vault', format: 'fieldnotes', readOnly: true };
  assert.deepEqual((await discovery.list(viewer(owner))).crates, [{ space: crateSpace, name: 'Notes', mode: 'owned' }, listed]);
  assert.deepEqual(await vaults.entries(owner), [{ space: vault, name: 'Old vault', mode: 'vault', ownerDid: owner }]);
  assert.deepEqual((await discovery.list(viewer(outsider))).crates.map(crate => crate.name), ['Theirs']);

  await vaults.enable(viewer(owner), { space: vault, name: 'Renamed' });
  assert.equal(await older.get(vault), undefined);
  assert.deepEqual((await storage.scoped('registry', 'vaultOwner').get(owner)).vaults[vault].name, 'Renamed');
  assert.deepEqual(await vaults.entries(owner), [{ space: vault, name: 'Renamed', mode: 'vault', ownerDid: owner }]);

  await older.set(vault, { space: vault, name: 'Old vault', mode: 'vault', ownerDid: owner });
  await vaults.disable(viewer(owner), { space: vault });
  assert.deepEqual(await vaults.entries(owner), []);
  assert.equal(await storage.scoped('registry', 'vaultOwner').get(owner), undefined);
  assert.deepEqual(await vaults.entries(outsider), [{ space: otherVault, name: 'Theirs', mode: 'vault', ownerDid: outsider }]);
});
