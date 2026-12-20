import assert from 'node:assert/strict';
import test from 'node:test';
import { containerEnv } from './container-env.mjs';

// Synthetic identifiers and secrets only.
const owners = 'did:web:owner.example,did:web:other.example';
const base = {
  CRATE_HOSTED_CONFIG_JSON: '{"entries":[]}',
  CRATE_OAUTH_STORAGE_KEY: 'storage-key-fixture',
  CRATE_OAUTH_SIGNING_KEYS: '[]',
};
const urls = { vault: 'http://vault.internal', index: 'http://index.internal' };
const today = {
  CRATE_OAUTH_VAULT_URL: urls.vault,
  CRATE_HOSTED_CONFIG_JSON: base.CRATE_HOSTED_CONFIG_JSON,
  CRATE_OAUTH_STORAGE_KEY: base.CRATE_OAUTH_STORAGE_KEY,
  CRATE_OAUTH_SIGNING_KEYS: base.CRATE_OAUTH_SIGNING_KEYS,
};
const run = env => {
  const logs = [];
  return { out: containerEnv({ ...base, ...env }, urls, line => logs.push(line)), logs };
};

test('vault reader flag unset: exactly today\'s environment, even with owners set', () => {
  for (const env of [{}, { CRATE_VAULT_READER_OWNERS: owners }, { CRATE_VAULT_ORIGIN: 'https://vault.example' }]) {
    const { out, logs } = run(env);
    assert.deepEqual(out, today);
    assert.deepEqual(logs, []);
  }
});

test('vault reader flag on without owners stays off and says why, naming no DID', () => {
  for (const missing of [{}, { CRATE_VAULT_READER_OWNERS: '' }, { CRATE_VAULT_READER_OWNERS: ' , ' }]) {
    const { out, logs } = run({ CRATE_VAULT_READER: '1', ...missing });
    assert.deepEqual(out, today);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Vault reader disabled/);
    assert.doesNotMatch(logs[0], /did:/);
  }
});

test('vault reader flag on with owners passes both through, and never the vault origin', () => {
  for (const flag of ['1', 'true']) {
    const { out, logs } = run({ CRATE_VAULT_READER: flag, CRATE_VAULT_READER_OWNERS: owners, CRATE_VAULT_ORIGIN: 'https://vault.example' });
    assert.deepEqual(out, { ...today, CRATE_VAULT_READER: flag, CRATE_VAULT_READER_OWNERS: owners });
    assert.deepEqual(logs, []);
  }
});

test('any other flag value stays off, silently', () => {
  for (const flag of ['yes', 'TRUE', 'True', 'on', '0', 'false', ' 1', '1 ', '']) {
    const { out, logs } = run({ CRATE_VAULT_READER: flag, CRATE_VAULT_READER_OWNERS: owners });
    assert.deepEqual(out, today, JSON.stringify(flag));
    assert.deepEqual(logs, []);
  }
});

test('the vault reader and the index flags are independent', () => {
  const index = { CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: 'index-key-fixture', CRATE_INDEX: {} };
  const { out } = run({ ...index, CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owners });
  assert.deepEqual(out, { ...today, CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owners, CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: 'index-key-fixture', CRATE_INDEX_URL: urls.index });
  const { out: indexOff, logs } = run({ CRATE_INDEX_ENABLED: 'true', CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owners });
  assert.deepEqual(indexOff, { ...today, CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owners });
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /did:/);
});
