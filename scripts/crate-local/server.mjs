import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { CrateError, createStore } from './store.mjs';
import { browserSessionMs, openLocalState } from './state.mjs';

const kitPath = process.env.AAK_KIT_ROOT;
const descriptor = process.env.CRATE_KIT_DESCRIPTOR;
const lease = process.env.CRATE_KIT_LEASE;
if (!kitPath || !descriptor || !/^[a-zA-Z0-9_-]{1,80}$/.test(lease ?? '')) {
  throw new Error('Set AAK_KIT_ROOT, CRATE_KIT_DESCRIPTOR and CRATE_KIT_LEASE');
}
const kitRequire = createRequire(resolve(kitPath, 'local-test-kit/package.json'));
const express = kitRequire('express');
const { z } = kitRequire('zod');
const { McpServer } = kitRequire('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = kitRequire('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { request } = await import(pathToFileURL(resolve(kitPath, 'examples/acceptance/kit-client.mjs')).href);
const config = JSON.parse(await readFile(descriptor, 'utf8'));
const agentGuide = await readFile(new URL('../../docs/crate-agent-guide.md', import.meta.url), 'utf8');
if (!/^[0-9a-f-]{36}$/.test(config.generation ?? '')) throw new Error('Invalid kit generation');
const state = openLocalState(resolve(dirname(descriptor), config.generation, 'crate-' + lease + '.sqlite'));
const store = createStore({ config, lease, request, state });

const space = z.string().min(1);
const uri = z.string().min(1);
const did = z.string().startsWith('did:');
const confirm = z.literal(true);
const tools = {
  list_crates: ['List readable Crates', {}],
  setup_space: ['Create an invited or group Crate as steward', {
    name: z.string(), mode: z.enum(['invited', 'group']), key: z.string(), confirm,
  }],
  connect_space: ['Connect a compatible existing Space managed by the fixture steward', {
    space, name: z.string(), confirm,
  }],
  list_members: ['List fixture accounts and their Space permissions as steward', { space }],
  add_member: ['Grant the confirmed DID Space access as steward', { space, did, write: z.boolean(), confirm }],
  remove_member: ['Remove and revoke access for the confirmed DID as steward', { space, did, confirm }],
  list_documents: ['List readable document paths in a Crate', { space }],
  add_record: ['Save Markdown at a path and return its record URI and CID', {
    space, path: z.string(), markdown: z.string(),
  }],
  search_crate: ['Find readable documents by path or Markdown text', { space, query: z.string() }],
  get_record: ['Read a Markdown document by record URI', { space, uri }],
  update_record: ['Replace Markdown in your document if its CID matches', {
    space, uri, expectedCid: z.string(), markdown: z.string(),
  }],
  delete_record: ['Delete your document if its CID matches', { space, uri, expectedCid: z.string() }],
};

const app = express();
app.disable('x-powered-by');
const port = Number(process.env.CRATE_LOCAL_PORT ?? 18724);
const origin = 'http://127.0.0.1:' + port;
app.use((req, res, next) => {
  if (req.headers.host !== '127.0.0.1:' + port || (req.headers.origin && req.headers.origin !== origin)) {
    return res.sendStatus(403);
  }
  res.set('Cache-Control', 'private, no-store');
  next();
});
app.use(express.json({ limit: '160kb' }));

async function session(token) {
  if (!token) throw new CrateError('Sign in with a disposable fixture account', 401);
  const response = await request(config.pds, '/xrpc/com.atproto.server.getSession', { token });
  if (!response.ok) throw new CrateError('Fixture session expired', 401);
  return { role: await store.roleForDid(response.data.did), did: response.data.did, handle: response.data.handle };
}

function cookie(req) {
  return (req.headers.cookie ?? '').split(';').map(part => part.trim())
    .find(part => part.startsWith('crate_fixture='))?.slice('crate_fixture='.length);
}

const pendingSessions = new Map();

function browserSession(req) {
  const id = cookie(req);
  if (!id) throw new CrateError('Sign in with a disposable fixture account', 401);
  if (!pendingSessions.has(id)) {
    const pending = validateBrowserSession(id).finally(() => pendingSessions.delete(id));
    pendingSessions.set(id, pending);
  }
  return pendingSessions.get(id);
}

async function validateBrowserSession(id) {
  const saved = state.session(id);
  if (!saved) throw new CrateError('Fixture session expired. Sign in again.', 401);
  const current = await request(config.pds, '/xrpc/com.atproto.server.getSession', { token: saved.access });
  if (current.ok && current.data.did === saved.did) {
    return { did: saved.did, handle: current.data.handle, role: await store.roleForDid(saved.did) };
  }
  if (![400, 401].includes(current.status)) throw new CrateError('Fixture session check unavailable', 503);

  const response = await request(config.pds, '/xrpc/com.atproto.server.refreshSession', {
    body: {}, token: saved.refresh,
  });
  if (!response.ok || response.data.did !== saved.did) {
    if (response.status >= 500) throw new CrateError('Fixture session renewal unavailable', 503);
    state.revokeSession(id);
    throw new CrateError('Fixture session expired. Sign in again.', 401);
  }
  state.renewSession(id, response.data);
  return { did: saved.did, handle: response.data.handle, role: await store.roleForDid(saved.did) };
}

app.post('/api/login', async (req, res) => {
  const { identifier, password } = req.body ?? {};
  if (typeof identifier !== 'string' || typeof password !== 'string') throw new CrateError('Enter a handle and password');
  const response = await request(config.pds, '/xrpc/com.atproto.server.createSession', {
    body: { identifier, password },
  });
  if (!response.ok) throw new CrateError('Fixture sign-in failed', 401);
  const viewer = await session(response.data.accessJwt);
  const previous = cookie(req);
  if (previous) state.revokeSession(previous);
  const id = state.createSession(response.data);
  res.cookie('crate_fixture', id, { httpOnly: true, sameSite: 'strict', maxAge: browserSessionMs }).json(viewer);
});
app.post('/api/logout', (req, res) => {
  const id = cookie(req);
  if (id) state.revokeSession(id);
  res.clearCookie('crate_fixture').sendStatus(204);
});
app.get('/api/session', async (req, res) => res.json(await browserSession(req)));
app.post('/api/operations/:name', async (req, res) => {
  const { role } = await browserSession(req);
  const operation = req.params.name;
  if (!Object.hasOwn(tools, operation)) throw new CrateError('Unknown Crate operation', 404);
  const input = z.object(tools[operation][1]).safeParse(req.body);
  if (!input.success) throw new CrateError('Invalid operation input');
  res.json(await store.run(role, operation, input.data));
});

app.post('/mcp', async (req, res) => {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
  const { role } = await session(token);
  const guideUri = 'crate://guide/agent';
  const server = new McpServer({ name: 'crate-local', version: '0.1.0' }, {
    instructions: 'Read the Crate agent guide at ' + guideUri +
      '. List Crates before choosing a destination. Use record URIs and CIDs for citations and deletion.',
  });
  server.registerResource('agent-guide', guideUri, {
    title: 'Crate agent guide', mimeType: 'text/markdown',
  }, async () => ({
    contents: [{ uri: guideUri, mimeType: 'text/markdown', text: agentGuide }],
  }));
  for (const [operation, [description, inputSchema]] of Object.entries(tools)) {
    server.registerTool(operation, { description, inputSchema }, async args => {
      try {
        const result = await store.run(role, operation, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const message = error instanceof CrateError ? error.message : 'Crate operation failed';
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    });
  }
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.get('/assets/markdown-it.js', (_req, res) => {
  const root = fileURLToPath(new URL('./node_modules/markdown-it/dist/browser/', import.meta.url));
  res.type('text/javascript').sendFile('markdown-it.esm.min.mjs', { root });
});
const workspaceRoot = fileURLToPath(new URL('../../web/crate-local/', import.meta.url));
app.use('/app', express.static(workspaceRoot));
const marketingRoot = process.env.CRATE_MARKETING_ROOT;
if (marketingRoot) {
  // Rehearse the route split with the existing marketing assets mounted read-only.
  app.get(['/library', '/library.html'], (_req, res) => res.redirect(302, '/app/'));
  app.use(express.static(resolve(marketingRoot)));
} else {
  app.use(express.static(workspaceRoot));
}
app.use((error, _req, res, _next) => {
  if (res.headersSent) return res.end();
  if (error instanceof CrateError) return res.status(error.status).json({ error: error.message });
  if (error.status === 400 || error.status === 413) return res.sendStatus(error.status);
  res.status(502).json({ error: 'Crate fixture service unavailable' });
});

if (process.env.CRATE_SEED_DEMO === '1' && !state.crates().length) {
  const [, member] = await store.actorDirectory();
  for (const [key, name, mode] of [
    ['team-weekly-plan', 'Team Weekly Plan', 'group'],
    ['invited-notes', 'Invited Notes', 'invited'],
  ]) {
    const { space } = await store.run('owner', 'setup_space', { key, name, mode, confirm: true });
    await store.run('owner', 'add_member', { space, did: member.did, write: mode === 'group', confirm: true });
    await store.run('owner', 'add_record', {
      space, path: 'weekly-plan/onboarding-review.md', markdown: '# Onboarding review\n\nThursday at 2 Pacific.',
    });
    if (mode === 'group') {
      await store.run('member', 'add_record', {
        space, path: 'weekly-plan/review-prep.md',
        markdown: '# Review prep\n\n- Read the **onboarding draft**.\n- Add questions for Thursday.',
      });
    }
  }
}
app.listen(port, '127.0.0.1', () => console.log('Crate local preview: ' + origin));
