// Private by default. Never derive membership from authorship or invite state.
import { createHash } from 'node:crypto';

const type = 'ink.fieldnotes.vault';
const info = 'ink.fieldnotes.info';

export function vaultTarget(owner, source, name) {
  if (typeof owner !== 'string' || !/^did:plc:[a-z2-7]{24}$/.test(owner) ||
      typeof source !== 'string' || !source.startsWith('at:space/' + owner + '/social.crate.experimental.documents/') ||
      source.split('/').length !== 4 || !/^[\w-]{1,128}$/.test(source.split('/')[3]) ||
      typeof name !== 'string' || !name.trim() || [...name].length > 64 || /[\x00-\x1f]/.test(name))
    throw new Error('Expected an owner, their source Crate and a vault name.');
  const skey = 'crate-' + createHash('sha256').update(source).digest('hex').slice(0, 32);
  const space = 'at:space/' + owner + '/' + type + '/' + skey;
  return {
    space, name, owner,
    scope: 'space:' + type + '?authority=' + owner + '&skey=' + skey + '&collection=' + info + '&action=create&manage=create',
    create: { spaceType: type, skey, policy: { $type: 'com.atproto.memberspace.policy',
      publicRead: false, publicWrite: false, publishPolicy: false, publishMembers: false } },
  };
}

// Never write into an existing Space on a retry. Reconcile partial results
// separately if either response is uncertain.
export async function createEmptyVault(owner, source, name, post) {
  const target = vaultTarget(owner, source, name);
  const { space } = await post('com.atproto.space.createSpace', target.create);
  if (space !== target.space) throw new Error('Unexpected destination.');
  const receipt = await post('com.atproto.space.createRecord', {
    space, repo: owner, collection: info, rkey: 'self',
    record: { $type: info, name, createdAt: new Date().toISOString() },
  });
  if (receipt.uri !== space + '/' + owner + '/' + info + '/self' || !receipt.cid)
    throw new Error('Check the vault metadata before continuing.');
  return space;
}
