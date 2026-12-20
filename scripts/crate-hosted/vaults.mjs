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

// Opt-in list of FieldNotes vaults, one row per space, kept in Crate's own
// storage. Empty unless an owner turns a vault on, so nothing changes for
// anyone else.
export function vaultStore(storage) {
  const rows = storage.scoped('registry', 'vault', forever);
  return {
    async enable(viewer, { space, name }) {
      const key = ownVault(viewer, space);
      const label = typeof name === 'string' ? name.trim() : '';
      if (!label || label.length > 120) throw new VaultError(400, 'Name the vault (up to 120 characters).', 'name');
      await rows.set(key, { space: key, name: label, mode: 'vault', ownerDid: viewer.did });
      return { space: key, enabled: true };
    },
    async disable(viewer, { space }) {
      const key = ownVault(viewer, space);
      await rows.del(key);
      return { space: key, enabled: false };
    },
    async entries() {
      return (await rows.list()).map(row => row.value);
    },
  };
}
