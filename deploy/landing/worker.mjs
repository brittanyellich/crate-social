export const ROOT_FILES = ['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png',
  '/icon-maskable-512.png', '/og-image.png', '/site.webmanifest', '/sitemap.xml', '/llms.txt'];
export const ATPROTO_DID = 'did:plc:z3gqvrsh4rlww5h4yht7sxhf';
export const SECURITY_TXT = [
  'Contact: https://github.com/brittanyellich/crate-social/security/advisories/new',
  'Expires: 2027-12-18T00:00:00.000Z',
  'Preferred-Languages: en',
  'Canonical: https://crate.social/.well-known/security.txt',
  '',
].join('\n');
const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
};

export default {
  async fetch(request, env) {
    const response = await route(request, env);
    const out = new Response(response.body, response);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value);
    return out;
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  if (url.pathname === '/') {
    url.pathname = '/index.html';
    const asset = await env.ASSETS.fetch(new Request(url, request));
    const response = new Response(asset.body, asset);
    response.headers.set('X-Crate-Landing-Revision', env.LANDING_REVISION ?? 'local');
    return response;
  }
  if (url.pathname === '/index.html') return Response.redirect(new URL('/', url), 301);
  if (url.pathname.startsWith('/community-landing/')) return env.ASSETS.fetch(request);
  if (ROOT_FILES.includes(url.pathname)) {
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    response.headers.set('Cache-Control', 'public, max-age=86400');
    if (url.pathname === '/site.webmanifest') response.headers.set('Content-Type', 'application/manifest+json');
    if (url.pathname === '/llms.txt') response.headers.set('Content-Type', 'text/plain; charset=utf-8');
    return response;
  }
  // The handle also resolves by DNS TXT; this keeps the HTTPS method working
  // now that the old static host no longer serves it.
  if (url.pathname === '/.well-known/atproto-did') {
    return new Response(ATPROTO_DID, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  }
  if (url.pathname === '/.well-known/security.txt' || url.pathname === '/security.txt') {
    return new Response(SECURITY_TXT, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
  }
  if (url.pathname === '/robots.txt') {
    return new Response('User-agent: *\nAllow: /\n\nSitemap: https://crate.social/sitemap.xml\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
  }
  // The catalog, directory, docs and account pages are retired; Crate is the app.
  if (/^\/(library|directory|docs|account|catalog)(\/|\.html$|$)|^\/catalog-snapshot\.json$/.test(url.pathname)) {
    return Response.redirect(new URL('/app/', url), 302);
  }
  return new Response('Not found', { status: 404 });
  }
