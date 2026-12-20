import assert from 'node:assert/strict';
import test from 'node:test';
import { containerEnv } from './container-env.mjs';

// Synthetic identifiers and secrets only.
const plcOwner = 'did:plc:' + 'a'.repeat(24);
const plcOther = 'did:plc:' + 'b'.repeat(24);
const owners = plcOwner + ',' + plcOther;
const webOwner = 'did:web:owner.example';
// No logged text may contain a DID, the owners value or any part of it.
const assertQuiet = (line, value) => {
  assert.doesNotMatch(line, /did:/);
  for (const part of String(value ?? '').split(',').map(entry => entry.trim()).filter(Boolean)) assert.ok(!line.includes(part), 'log names ' + part);
};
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

test('vault reader flag on with missing, empty or malformed owners stays off, logging the reason only', () => {
  for (const value of [
    undefined, '', '   ', ',', ' , ,, ',
    'owner.example', '@owner.example', 'junk', 'did:example:owner', 'did:plc:short', 'did:web:',
    plcOwner + ',owner.example', plcOwner + ',junk-value', plcOwner + ' ' + plcOther,
    // did:web is refused, alone or anywhere in the list: the whole list fails.
    webOwner, plcOwner + ',' + webOwner, webOwner + ',' + plcOwner,
  ]) {
    const { out, logs } = run({ CRATE_VAULT_READER: '1', ...(value !== undefined && { CRATE_VAULT_READER_OWNERS: value }) });
    assert.deepEqual(out, today, JSON.stringify(value));
    assert.equal(logs.length, 1, JSON.stringify(value));
    assert.match(logs[0], /^Vault reader disabled: /);
    assertQuiet(logs[0], value);
  }
});

test('vault reader flag on with owners passes both through, and never the vault origin', () => {
  for (const flag of ['1', 'true']) {
    const { out, logs } = run({ CRATE_VAULT_READER: flag, CRATE_VAULT_READER_OWNERS: owners, CRATE_VAULT_ORIGIN: 'https://vault.example' });
    assert.deepEqual(out, { ...today, CRATE_VAULT_READER: flag, CRATE_VAULT_READER_OWNERS: owners });
    assert.deepEqual(logs, []);
  }
  // A single valid did:plc, and a list with spaces, passed as the clean list.
  assert.deepEqual(run({ CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: plcOwner }).out, { ...today, CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: plcOwner });
  assert.deepEqual(run({ CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: ' ' + plcOwner + ' , ' + plcOther + ',' }).out, { ...today, CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owners });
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
  assertQuiet(logs[0], owners);
});

test('migration lists pass only with the vault reader on, each dropped whole on any bad entry, never logged', () => {
  const space = 'at:space/' + plcOwner + '/social.crate.experimental.documents/demo';
  const on = { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: plcOwner };
  const lists = { CRATE_MIGRATION_AUTHORS: plcOther, CRATE_MIGRATION_EXCLUDED_CRATES: space };
  assert.deepEqual(run(lists).out, today);
  assert.deepEqual(run({ ...on, ...lists }).out, { ...today, ...on, ...lists });
  const bad = run({ ...on, CRATE_MIGRATION_AUTHORS: plcOther + ',' + webOwner, CRATE_MIGRATION_EXCLUDED_CRATES: space + ',Secret crate' });
  assert.deepEqual(bad.out, { ...today, ...on });
  assert.equal(bad.logs.length, 2);
  for (const line of bad.logs) {
    assertQuiet(line, plcOther + ',' + webOwner);
    assert.ok(!line.includes('Secret crate') && !line.includes('demo'));
  }
});
