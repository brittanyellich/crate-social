export const ROOT_FILES = ['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png',
  '/icon-maskable-512.png', '/og-image.png', '/site.webmanifest', '/sitemap.xml', '/llms.txt'];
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
  // The catalog, directory, docs and account pages are retired; Crate is the app.
  if (/^\/(library|directory|docs|account|catalog)(\/|\.html$|$)|^\/catalog-snapshot\.json$/.test(url.pathname)) {
    return Response.redirect(new URL('/app/', url), 302);
  }
  return new Response('Not found', { status: 404 });
  }
