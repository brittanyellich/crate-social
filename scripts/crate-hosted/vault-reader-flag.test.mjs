import test from 'node:test';
import assert from 'node:assert/strict';
import { requireVaultReader, vaultReaderEnabledFor, vaultReaderFlagOn, vaultReaderOwners } from './vault-reader-flag.mjs';

// Synthetic identifiers only.
const owner = 'did:plc:' + 'a'.repeat(24);
const other = 'did:plc:' + 'b'.repeat(24);
const web = 'did:web:vault.example';

test('the vault reader flag is off by default and only "1" or "true" turn it on', () => {
  assert.equal(vaultReaderFlagOn({}), false);
  for (const value of ['', '0', 'false', 'TRUE', 'True', 'yes', 'on', ' 1', '1 ', 'true ']) {
    assert.equal(vaultReaderFlagOn({ CRATE_VAULT_READER: value }), false, JSON.stringify(value));
  }
  assert.equal(vaultReaderFlagOn({ CRATE_VAULT_READER: '1' }), true);
  assert.equal(vaultReaderFlagOn({ CRATE_VAULT_READER: 'true' }), true);
});

test('the owner allowlist keeps only valid did:plc entries, ignoring did:web and the rest', () => {
  assert.deepEqual([...vaultReaderOwners(undefined)], []);
  assert.deepEqual([...vaultReaderOwners('')], []);
  assert.deepEqual([...vaultReaderOwners(` ${owner} ,${web},,did:key:z6Mk,did:plc:short,${owner}x,DID:PLC:${'a'.repeat(24)},did:web:,https://x.example`)], [owner]);
  assert.deepEqual([...vaultReaderOwners(web)], []);
  assert.deepEqual([...vaultReaderOwners(`${owner}\n${other}`)], []);
});

test('vaultReaderEnabledFor needs both the flag and an allowlisted DID', () => {
  const owners = { CRATE_VAULT_READER_OWNERS: owner + ',' + web };
  assert.equal(vaultReaderEnabledFor(owner, owners), false);
  assert.equal(vaultReaderEnabledFor(owner, { ...owners, CRATE_VAULT_READER: 'false' }), false);
  assert.equal(vaultReaderEnabledFor(owner, { CRATE_VAULT_READER: '1' }), false);
  assert.equal(vaultReaderEnabledFor(other, { ...owners, CRATE_VAULT_READER: '1' }), false);
  assert.equal(vaultReaderEnabledFor(undefined, { ...owners, CRATE_VAULT_READER: '1' }), false);
  assert.equal(vaultReaderEnabledFor(owner, { ...owners, CRATE_VAULT_READER: '1' }), true);
  // A did:web owner fails closed in the container.
  assert.equal(vaultReaderEnabledFor(web, { ...owners, CRATE_VAULT_READER: 'true' }), false);
  assert.equal(vaultReaderEnabledFor(web, { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: web }), false);
});

test('the feature bit is false when the process environment leaves the flag unset', () => {
  if (process.env.CRATE_VAULT_READER !== undefined) return;
  assert.equal(vaultReaderEnabledFor(owner), false);
});

const run = async (gate, req = {}) => {
  const res = { status: undefined, sendStatus(code) { this.status = code; return this; } };
  let passed = false, failure;
  await gate(req, res, error => { if (error) failure = error; else passed = true; });
  return { status: res.status, passed, failure };
};

test('requireVaultReader answers 404 unless the reader is enabled for the viewer', async () => {
  let looked = 0;
  const viewerOf = did => async () => { looked++; return did && { did }; };
  const on = { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owner };
  assert.deepEqual(await run(requireVaultReader(viewerOf(owner), {})), { status: 404, passed: false, failure: undefined });
  assert.equal(looked, 0, 'flag off answers before any session lookup');
  assert.equal((await run(requireVaultReader(viewerOf(undefined), on))).status, 404);
  assert.equal((await run(requireVaultReader(viewerOf(other), on))).status, 404);
  const req = {};
  assert.deepEqual(await run(requireVaultReader(viewerOf(owner), on), req), { status: undefined, passed: true, failure: undefined });
  assert.equal(req.vaultReaderViewer.did, owner);
  const broken = new Error('session store down');
  assert.equal((await run(requireVaultReader(async () => { throw broken; }, on))).failure, broken);
});
