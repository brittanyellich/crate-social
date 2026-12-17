import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Cloudflare route semantics: a pattern without a trailing * matches the
// host and path exactly (any query string misses it); a trailing * is a
// prefix match on host, path and query.
const routed = (patterns, url) => {
  const { host, pathname, search } = new URL(url);
  const target = host + pathname + search;
  return patterns.some(pattern => pattern.endsWith('*') ? target.startsWith(pattern.slice(0, -1)) : target === pattern);
};

test('MCP requests with a query string or trailing slash reach the Worker', async () => {
  const text = await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  const patterns = [...text.matchAll(/"pattern":\s*"([^"]+)"/g)].map(match => match[1]);
  for (const url of ['https://crate.social/mcp', 'https://crate.social/mcp?codemode=false', 'https://crate.social/mcp/']) {
    assert.ok(routed(patterns, url), url + ' is not routed to the Worker');
  }
});
