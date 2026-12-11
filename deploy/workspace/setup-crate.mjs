// Sets up a Crate owned by a group on its Group Host, through an OAuth session
// as the group that a group admin approves in the host's console. No group
// credential is ever handled here.
//
//   node setup-crate.mjs login                 # prints the approval link
//   node setup-crate.mjs create                # idempotent; seeds README.md once
//   node setup-crate.mjs entry                 # prints the CRATE_HOSTED_CONFIG_JSON entry
//   node setup-crate.mjs show                  # policy, members, documents
//   node setup-crate.mjs add-member <did>      # invited crates: read-only member
//   node setup-crate.mjs remove-member <did>
//   node setup-crate.mjs delete <space-key>    # ends the Space; repeat its key to confirm
//
// Env:
//   CRATE_GROUP      group DID (its PDS is the Group Host)
//   CRATE_KEY        Space key, e.g. reading-list
//   CRATE_NAME       display name shown in Crate
//   CRATE_MODE       community (every group member reads) or invited (named readers)
//   CRATE_STATE_DIR  private directory for the encrypted admin session
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildAtprotoLoopbackClientMetadata, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { openOAuthStorage } from '../../scripts/crate-hosted/oauth-storage.mjs';

const { CRATE_GROUP: group, CRATE_KEY: skey, CRATE_NAME: name, CRATE_MODE: mode = 'community', CRATE_STATE_DIR: dir } = process.env;
if (!/^did:plc:[a-z2-7]{24}$/.test(group ?? '') || !/^[a-z0-9-]{1,64}$/.test(skey ?? '') || !name?.trim() ||
    !['community', 'invited'].includes(mode) || !dir) {
  throw new Error('Set CRATE_GROUP, CRATE_KEY, CRATE_NAME, CRATE_MODE (community|invited) and CRATE_STATE_DIR');
}
const spaceType = 'social.crate.experimental.documents';
const collection = 'social.crate.experimental.document';
const space = `at:space/${group}/${spaceType}/${skey}`;
const port = 18791;
const scope = ['atproto',
  `space:${spaceType}?authority=${group}&skey=${skey}&collection=${collection}&action=read&action=create&manage=create&manage=update&manage=delete`,
].join(' ');
// A community crate follows the group's roles, so joining or leaving the group
// is the only access change. An invited crate keeps an explicit reader list.
const policy = mode === 'community'
  ? { $type: 'org.atgrp.policy', publicRead: false, unlisted: true, grants: [
      { role: 'member', read: true, write: false },
      { role: 'admin', read: true, write: false, permissions: [`space:${spaceType}?collection=${collection}&action=create&action=update&action=delete`] },
    ] }
  : { $type: 'com.atproto.memberspace.policy', publicRead: false, publicWrite: false, publishPolicy: false, publishMembers: false };

const pds = await fetch('https://plc.directory/' + group).then(r => r.json())
  .then(doc => doc.service?.find(s => s.id === '#atproto_pds')?.serviceEndpoint);
if (!pds) throw new Error('Group has no PDS');

await mkdir(dir, { recursive: true, mode: 0o700 });
const keyFile = join(dir, 'storage.key');
const key = await readFile(keyFile).catch(async () => {
  const fresh = randomBytes(32);
  await writeFile(keyFile, fresh, { mode: 0o600 });
  return fresh;
});
const storage = openOAuthStorage(join(dir, `crate-${skey}.sqlite`), key);
const client = new NodeOAuthClient({
  clientMetadata: buildAtprotoLoopbackClientMetadata({ scope, redirect_uris: [`http://127.0.0.1:${port}/callback`] }),
  stateStore: storage.scoped('admin', 'state', Date.now() + 15 * 60_000),
  sessionStore: storage.scoped('admin', 'session', Date.now() + 30 * 24 * 3600_000),
  requestLock: requestLocalLock,
});

async function call(session, method, nsid, body) {
  const init = method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const response = await session.fetchHandler('/xrpc/' + nsid + (method === 'GET' ? '?' + new URLSearchParams(body) : ''), init);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

const [command, arg] = process.argv.slice(2);
if (command === 'login') {
  const url = await client.authorize(group, { scope });
  console.log('Open this link, sign in as yourself, and approve "Sign it in as" the group:\n' + url.href);
  await new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      if (!req.url.startsWith('/callback')) return res.writeHead(404).end();
      try {
        const { session } = await client.callback(new URL(req.url, `http://127.0.0.1:${port}`).searchParams);
        if (session.did !== group) throw new Error('Session subject is not the group');
        const info = await session.getTokenInfo(false);
        res.end('Approved. You can close this tab.');
        console.log(JSON.stringify({ subject: session.did, grantedScope: info.scope }));
        server.close(resolve);
      } catch (error) {
        res.writeHead(400).end('Approval failed: ' + error.message);
        server.close(() => reject(error));
      }
    }).listen(port, '127.0.0.1');
  });
} else if (command === 'entry') {
  const host = await fetch(new URL('/.well-known/did.json', pds)).then(r => r.json());
  console.log(JSON.stringify({
    entry: mode === 'community'
      ? { space, mode: 'group', name, host: host.id, groupDid: group }
      : { space, mode: 'invited', name, recipientDid: arg ?? '<reader DID>' },
    ...(mode === 'community' && { groupHost: { origin: new URL(pds).origin, audience: host.id } }),
  }, null, 2));
} else {
  const session = await client.restore(group);
  if (command === 'create') {
    const current = await call(session, 'GET', 'com.atproto.space.getSpace', { space });
    if (current.status === 200 && JSON.stringify(current.body.policy?.grants) !== JSON.stringify(policy.grants ?? current.body.policy?.grants)) {
      const updated = await call(session, 'POST', 'com.atproto.space.updateSpace', { space, policy });
      if (updated.status !== 200) throw new Error(JSON.stringify(updated));
    }
    if (current.status !== 200) {
      const created = await call(session, 'POST', 'com.atproto.space.createSpace', { spaceType, skey, policy });
      if (created.status !== 200 && created.body.error !== 'SpaceAlreadyExists') throw new Error(JSON.stringify(created));
    }
    const existing = await call(session, 'GET', 'com.atproto.space.listRecords', { space, repo: group, collection, limit: 1 });
    if (existing.status === 200 && existing.body.records.length === 0) {
      const record = await call(session, 'POST', 'com.atproto.space.createRecord', {
        space, repo: group, collection,
        record: { $type: collection, path: 'README.md', createdAt: new Date().toISOString(), markdown: `# ${name}\n\nWelcome to this crate.` },
      });
      if (record.status !== 200) throw new Error(JSON.stringify(record));
    }
    console.log(JSON.stringify({ space, getSpace: (await call(session, 'GET', 'com.atproto.space.getSpace', { space })).body }));
  } else if (command === 'show') {
    console.log(JSON.stringify({
      space: (await call(session, 'GET', 'com.atproto.space.getSpace', { space })).body,
      ...(mode === 'invited' && { members: (await call(session, 'GET', 'com.atproto.memberspace.listMembers', { space })).body }),
      documents: (await call(session, 'GET', 'com.atproto.space.listRecords', { space, repo: group, collection })).body.records?.map(r => r.value.path),
    }, null, 2));
  } else if (command === 'add-member' || command === 'remove-member') {
    if (mode !== 'invited') throw new Error('Community crates follow group membership; change it in the group instead');
    if (!/^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/.test(arg ?? '')) throw new Error('Expected a reader DID');
    console.log(JSON.stringify(command === 'add-member'
      ? await call(session, 'POST', 'com.atproto.memberspace.putMembers', { space, members: [{ did: arg, read: true, write: false }] })
      : await call(session, 'POST', 'com.atproto.memberspace.removeMembers', { space, dids: [arg] })));
  } else if (command === 'delete') {
    if (arg !== skey) throw new Error('Repeat the Space key to confirm deleting ' + space);
    console.log(JSON.stringify(await call(session, 'POST', 'com.atproto.space.deleteSpace', { space })));
  } else {
    throw new Error('Unknown command');
  }
}
storage.close();
