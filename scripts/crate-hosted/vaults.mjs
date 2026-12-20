import { SpaceRef } from '@atproto/syntax';

export const vaultType = 'ink.fieldnotes.vault';
const forever = Date.UTC(9999, 0);

export class VaultError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The space's own DID is its owner: a vault at at:space/<did>/ink.fieldnotes.vault/…
// can be switched on only by that same account. Nothing is read from or
// written to the vault; this only decides whether Crate lists it.
export function ownVault(viewer, space) {
  let ref;
  try {
    ref = SpaceRef.parse(String(space ?? ''));
  } catch {
    throw new VaultError(400, 'Pass the vault’s at:space URI.', 'bad_space');
  }
  if (ref.spaceType !== vaultType) throw new VaultError(400, 'That isn’t a FieldNotes vault.', 'not_vault');
  if (ref.spaceDid !== viewer.did) throw new VaultError(403, 'Only the vault’s owner can switch this on.', 'not_owner');
  return ref.toString();
}

// Opt-in list of FieldNotes vaults, kept in Crate's own storage: one row per
// owner DID, holding that owner's switched-on vaults, so a listing reads only
// the viewer's row. Empty unless an owner turns a vault on, so nothing
// changes for anyone else.
//
// Rows written before this layout (one per space, keyed by space URI) are
// still read, but only those whose key names the viewer as the space's DID.
// Turning a vault on or off moves it to the new layout. No migration runs.
export function vaultStore(storage) {
  const byOwner = storage.scoped('registry', 'vaultOwner', forever);
  const legacy = storage.scoped('registry', 'vault', forever);
  const ownerOfKey = key => {
    try {
      return SpaceRef.parse(key).spaceDid;
    } catch {
      return undefined;
    }
  };
  const own = async did => (await byOwner.get(did))?.vaults ?? {};
  const save = async (did, vaults) => Object.keys(vaults).length
    ? byOwner.set(did, { ownerDid: did, vaults })
    : byOwner.del(did);
  return {
    async enable(viewer, { space, name }) {
      const key = ownVault(viewer, space);
      const label = typeof name === 'string' ? name.trim() : '';
      if (!label || label.length > 120) throw new VaultError(400, 'Name the vault (up to 120 characters).', 'name');
      await save(viewer.did, { ...await own(viewer.did), [key]: { space: key, name: label, mode: 'vault', ownerDid: viewer.did } });
      await legacy.del(key);
      return { space: key, enabled: true };
    },
    async disable(viewer, { space }) {
      const key = ownVault(viewer, space);
      const { [key]: _dropped, ...rest } = await own(viewer.did);
      await save(viewer.did, rest);
      await legacy.del(key);
      return { space: key, enabled: false };
    },
    // Only the given owner's vaults, including malformed rows filed under them.
    async entries(did) {
      const current = await own(did);
      const older = (await legacy.list())
        .filter(row => ownerOfKey(row.key) === did && !Object.hasOwn(current, row.key))
        .map(row => row.value);
      return [...Object.values(current), ...older];
    },
  };
}
