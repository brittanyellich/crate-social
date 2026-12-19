// What an agent needs to know about Crate, in one place. The homepage block,
// /llms.txt and the MCP server's instructions are all built from this config
// (structure from agent-app-kit templates/for-agents at 7039de2). It has no
// dependencies so the landing build can import it.

export const accessTtl = 60 * 60_000;
export const grantTtl = 90 * 24 * 60 * 60_000;
export const maxMarkdownKb = 512;
export const maxMcpRequest = '4mb';

export const CRATE = {
  name: 'Crate',
  purpose: 'Shared, signed Markdown context for people and their agents on atproto. Agents connect as their own atproto account and see only the crates that account belongs to; what they save is written to their own repository.',
  origin: 'https://crate.social',
  mcpPath: '/mcp',
  authorizationServer: 'https://crate.social',
  scopes: [{ name: 'crate', what: 'Read and write the crates your account belongs to, as your account' }],
  accessTokenLifetime: 'last 1 hour',
  refreshLifetime: 'tokens rotate on use and expire after 30 days without renewal or 90 days after approval, whichever comes first',
  firstCall: { resource: 'crate://guide/agent', tool: 'get_agent_guide', then: 'list_crates' },
  limits: 'a document holds at most ' + maxMarkdownKb + ' KB of Markdown; an MCP request body at most 4 MB',
  docsUrl: 'https://crate.social/llms.txt',
};

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = s => String(s).replace(/[&<>"']/g, ch => ESC[ch]);

export const mcpUrl = c => new URL(c.mcpPath, c.origin).href;

export function metadataPaths(c) {
  const path = new URL(mcpUrl(c)).pathname.replace(/\/$/, '');
  return { root: '/.well-known/oauth-protected-resource', path: path && path !== '/' ? '/.well-known/oauth-protected-resource' + path : null };
}

export const RULES = [
  'Re-read state before acting again. After a timeout or an unclear error, read first; never re-post a write, because it may already have happened.',
  'Unknown query parameters on the MCP URL are ignored (for example a client-added `?codemode=false`), so they never change behavior or cause an error.',
  'A 401 means sign in (or renew) through OAuth; follow `resource_metadata` in the `WWW-Authenticate` header. A tool error saying you can’t read or write a crate means you are signed in but not allowed; asking again won’t help. A crate’s owner adds accounts from People at https://crate.social/app/.',
];

function facts(c) {
  const p = metadataPaths(c);
  return { mcp: mcpUrl(c), metaRoot: new URL(p.root, c.origin).href, metaPath: p.path ? new URL(p.path, c.origin).href : null };
}

const firstSteps = c => 'read `' + c.firstCall.resource + '` (or call `' + c.firstCall.tool + '` if your client can’t read resources), then call `' + c.firstCall.then + '`';

export function serverInstructions(c, handle) {
  return [
    'You are signed in to ' + c.name + ' as ' + handle + '.',
    'First, ' + firstSteps(c) + ' before choosing where to read or save.',
    'Limits: ' + c.limits + '.',
    ...RULES,
  ].join('\n');
}

export function llmsTxt(c) {
  const f = facts(c);
  const md = s => String(s).replace(/[\r\n]+/g, ' ');
  return `# ${md(c.name)}

> ${md(c.purpose)}

## For agents

- MCP server (Streamable HTTP): ${f.mcp}
- Sign-in: OAuth 2.1 with PKCE (S256). Register your client with Dynamic Client Registration (DCR) at the authorization server (${md(c.authorizationServer)}); its metadata is at /.well-known/oauth-authorization-server.
- Protected-resource metadata: ${f.metaRoot}${f.metaPath ? ' and ' + f.metaPath : ''}
- Scopes: ${c.scopes.map(s => '`' + md(s.name) + '` (' + md(s.what) + ')').join(', ')}.
- Lifetimes: access tokens ${md(c.accessTokenLifetime)}; refresh ${md(c.refreshLifetime)}.
- First: ${firstSteps(c)}.
- Limits: ${md(c.limits)}.

## Rules

${RULES.map(r => '- ' + r).join('\n')}

## More

- App: ${f.mcp.replace(/\/mcp$/, '/app/')}
- Source: https://github.com/brittanyellich/crate-social
`;
}

export function forAgentsBlock(c) {
  const f = facts(c);
  const code = s => '<code>' + esc(s) + '</code>';
  const rich = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
  return `<section class="agents" id="for-agents" aria-labelledby="for-agents-title">
      <h2 id="for-agents-title">For agents</h2>
      <p>${esc(c.purpose)}</p>
      <dl>
        <dt>MCP server</dt><dd>${code(f.mcp)} (Streamable HTTP)</dd>
        <dt>Sign-in</dt><dd>OAuth 2.1 with PKCE (S256) and Dynamic Client Registration (DCR). Metadata: ${code(f.metaRoot)}${f.metaPath ? ' and ' + code(f.metaPath) : ''}</dd>
        <dt>Scope</dt><dd>${c.scopes.map(s => code(s.name) + ': ' + esc(s.what)).join('<br>')}</dd>
        <dt>Lifetimes</dt><dd>Access tokens ${esc(c.accessTokenLifetime)}; refresh ${esc(c.refreshLifetime)}.</dd>
        <dt>First</dt><dd>${rich(firstSteps(c).replace(/^r/, 'R'))}.</dd>
        <dt>Limits</dt><dd>${esc(c.limits.replace(/^a/, 'A'))}.</dd>
      </dl>
      <ul class="rules">${RULES.map(r => '<li>' + rich(r) + '</li>').join('')}</ul>
      <p>Machine-readable: <a href="/llms.txt">/llms.txt</a></p>
    </section>`;
}
