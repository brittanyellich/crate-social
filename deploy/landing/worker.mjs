export default {
  async fetch(request, env) {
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
    if (url.pathname.startsWith('/community-landing/')) return env.ASSETS.fetch(request);
    // The catalog, directory, docs and account pages are retired; Crate is the app.
    if (/^\/(library|directory|docs|account|catalog)(\/|\.html$|$)|^\/catalog-snapshot\.json$/.test(url.pathname)) {
      return Response.redirect(new URL('/app/', url), 302);
    }
    return new Response('Not found', { status: 404 });
  },
};
