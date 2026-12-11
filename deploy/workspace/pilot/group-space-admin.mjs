// Creates and manages Crate's pilot Space owned by a group, through an OAuth
// session as the group that a group admin approves in the Group Host console.
// No group credential is ever handled here.
//
//   node group-space-admin.mjs login              # prints the approval link
//   node group-space-admin.mjs create             # idempotent; prints the Space URI
//   node group-space-admin.mjs add-member <did>   # read-only member
//   node group-space-admin.mjs remove-member <did>
//   node group-space-admin.mjs show
//
// Env: CRATE_PILOT_GROUP (group DID), CRATE_PILOT_STATE_DIR (private dir).
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildAtprotoLoopbackClientMetadata, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { openOAuthStorage } from '../../../scripts/crate-hosted/oauth-storage.mjs';

const group = process.env.CRATE_PILOT_GROUP;
const dir = process.env.CRATE_PILOT_STATE_DIR;
if (!/^did:plc:[a-z2-7]{24}$/.test(group ?? '') || !dir) throw new Error('Set CRATE_PILOT_GROUP and CRATE_PILOT_STATE_DIR');
const spaceType = 'social.crate.experimental.documents';
const skey = 'crate-pilot-disposable';
const space = `at:space/${group}/${spaceType}/${skey}`;
const port = 18791;
const scope = ['atproto',
  `space:${spaceType}?authority=${group}&skey=${skey}&collection=social.crate.experimental.document&action=read&action=create&manage=create&manage=update&manage=delete`,
].join(' ');

await mkdir(dir, { recursive: true, mode: 0o700 });
const keyFile = join(dir, 'storage.key');
const key = await readFile(keyFile).catch(async () => {
  const fresh = randomBytes(32);
  await writeFile(keyFile, fresh, { mode: 0o600 });
  return fresh;
});
const storage = openOAuthStorage(join(dir, 'group-session.sqlite'), key);
const far = Date.now() + 30 * 24 * 3600_000;
const client = new NodeOAuthClient({
  clientMetadata: buildAtprotoLoopbackClientMetadata({ scope, redirect_uris: [`http://127.0.0.1:${port}/callback`] }),
  stateStore: storage.scoped('admin', 'state', Date.now() + 15 * 60_000),
  sessionStore: storage.scoped('admin', 'session', far),
  requestLock: requestLocalLock,
});

async function call(session, method, nsid, body) {
  const init = method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const path = '/xrpc/' + nsid + (method === 'GET' ? '?' + new URLSearchParams(body) : '');
  const response = await session.fetchHandler(path, init);
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  return { status: response.status, body: parsed };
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
        const info = await session.getTokenInfo(false);
        if (session.did !== group) throw new Error('Session subject is not the group');
        res.end('Approved. You can close this tab.');
        console.log(JSON.stringify({ subject: session.did, grantedScope: info.scope }));
        server.close(resolve);
      } catch (error) {
        res.writeHead(400).end('Approval failed: ' + error.message);
        server.close(() => reject(error));
      }
    }).listen(port, '127.0.0.1');
  });
} else {
  const session = await client.restore(group);
  if (command === 'create') {
    const existing = await call(session, 'GET', 'com.atproto.space.getSpace', { space });
    if (existing.status !== 200) {
      const created = await call(session, 'POST', 'com.atproto.space.createSpace', {
        spaceType, skey,
        policy: { $type: 'com.atproto.memberspace.policy', publicRead: false, publicWrite: false, publishPolicy: false, publishMembers: false },
      });
      if (created.status !== 200 && created.body.error !== 'SpaceAlreadyExists') throw new Error(JSON.stringify(created));
      const record = await call(session, 'POST', 'com.atproto.space.createRecord', {
        space, repo: group, collection: 'social.crate.experimental.document',
        record: { $type: 'social.crate.experimental.document', path: 'README.md', createdAt: new Date().toISOString(),
          markdown: '# Crate pilot (disposable)\n\nTest Space for the Community Crate hosted pilot. Safe to delete.' },
      });
      console.log(JSON.stringify({ record: record.status, error: record.body.error }));
    }
    console.log(JSON.stringify({ space, getSpace: (await call(session, 'GET', 'com.atproto.space.getSpace', { space })).body }));
  } else if (command === 'seed') {
    const record = await call(session, 'POST', 'com.atproto.space.createRecord', {
      space, repo: group, collection: 'social.crate.experimental.document',
      record: { $type: 'social.crate.experimental.document', path: 'README.md', createdAt: new Date().toISOString(),
        markdown: '# Crate pilot (disposable)\n\nTest Space for the Community Crate hosted pilot. Safe to delete.' },
    });
    console.log(JSON.stringify(record));
    console.log(JSON.stringify(await call(session, 'GET', 'com.atproto.space.listRecords', { space, repo: group, collection: 'social.crate.experimental.document' })));
  } else if (command === 'add-member' || command === 'remove-member') {
    if (!/^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/.test(arg ?? '')) throw new Error('Expected a member DID');
    const result = command === 'add-member'
      ? await call(session, 'POST', 'com.atproto.memberspace.putMembers', { space, members: [{ did: arg, read: true, write: false }] })
      : await call(session, 'POST', 'com.atproto.memberspace.removeMembers', { space, dids: [arg] });
    console.log(JSON.stringify(result));
  } else if (command === 'show') {
    console.log(JSON.stringify(await call(session, 'GET', 'com.atproto.memberspace.listMembers', { space })));
  } else {
    throw new Error('Unknown command');
  }
}
storage.close();
