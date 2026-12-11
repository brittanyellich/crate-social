// Publishes the Space declaration for Crate's pilot Space type as a
// com.atproto.lexicon.schema record, through a loopback OAuth session the
// publishing account approves. Resolvers find it via
// _lexicon.experimental.crate.social TXT "did=<publisher>".
//
//   node publish-space-declaration.mjs login   # prints the approval link
//   node publish-space-declaration.mjs put     # writes and reads back
//
// Env: CRATE_LEXICON_PUBLISHER (DID), CRATE_PILOT_STATE_DIR (private dir).
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildAtprotoLoopbackClientMetadata, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { openOAuthStorage } from '../../../scripts/crate-hosted/oauth-storage.mjs';

const publisher = process.env.CRATE_LEXICON_PUBLISHER;
const dir = process.env.CRATE_PILOT_STATE_DIR;
if (!/^did:plc:[a-z2-7]{24}$/.test(publisher ?? '') || !dir) throw new Error('Set CRATE_LEXICON_PUBLISHER and CRATE_PILOT_STATE_DIR');
const nsid = 'social.crate.experimental.documents';
const port = 18792;
const scope = 'atproto repo:com.atproto.lexicon.schema?action=create&action=update';
const schema = {
  $type: 'com.atproto.lexicon.schema',
  lexicon: 1,
  id: nsid,
  description: 'A Crate Space: a shared folder of Markdown documents. Experimental; may change.',
  defs: {
    main: {
      type: 'space',
      key: 'any',
      title: 'Crate documents',
      collections: ['social.crate.experimental.document'],
    },
  },
};

await mkdir(dir, { recursive: true, mode: 0o700 });
const keyFile = join(dir, 'storage.key');
const key = await readFile(keyFile).catch(async () => {
  const fresh = randomBytes(32);
  await writeFile(keyFile, fresh, { mode: 0o600 });
  return fresh;
});
const storage = openOAuthStorage(join(dir, 'publisher-session.sqlite'), key);
const client = new NodeOAuthClient({
  clientMetadata: buildAtprotoLoopbackClientMetadata({ scope, redirect_uris: [`http://127.0.0.1:${port}/callback`] }),
  stateStore: storage.scoped('publisher', 'state', Date.now() + 15 * 60_000),
  sessionStore: storage.scoped('publisher', 'session', Date.now() + 7 * 24 * 3600_000),
  requestLock: requestLocalLock,
});

const command = process.argv[2];
if (command === 'login') {
  const url = await client.authorize(publisher, { scope });
  console.log('Open this link and approve:\n' + url.href);
  await new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      if (!req.url.startsWith('/callback')) return res.writeHead(404).end();
      try {
        const { session } = await client.callback(new URL(req.url, `http://127.0.0.1:${port}`).searchParams);
        if (session.did !== publisher) throw new Error('Session subject is not the publisher');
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
} else if (command === 'put') {
  const session = await client.restore(publisher);
  const put = await session.fetchHandler('/xrpc/com.atproto.repo.putRecord', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: publisher, collection: 'com.atproto.lexicon.schema', rkey: nsid, record: schema }),
  });
  console.log(JSON.stringify({ put: put.status, body: await put.json() }));
  const query = new URLSearchParams({ repo: publisher, collection: 'com.atproto.lexicon.schema', rkey: nsid });
  const read = await session.fetchHandler('/xrpc/com.atproto.repo.getRecord?' + query);
  console.log(JSON.stringify({ get: read.status, body: await read.json() }));
} else {
  throw new Error('Unknown command');
}
storage.close();
