// Content-Security-Policy for the /app workspace, sent report-only for now so
// nothing changes for browsers. No source names the serving origin, so the
// same policy is correct on whichever origin serves the app.
//  - img-src: profile avatars come from cdn.bsky.app; icons are same-origin.
//  - font-src/manifest-src: the bundled woff2 fonts and the web manifest.
//  - connect-src https: (any HTTPS origin, deliberately): handle typeahead
//    calls the public Bluesky API, and later readers talk to each user's PDS.
//  - form-action https: (any HTTPS origin, deliberately): OAuth forms post
//    here, then redirect to the user's own authorization server, which can be
//    any host. Narrowing either one is a decision for enforcement.
export const appCspDirectives = Object.freeze([
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' https://cdn.bsky.app",
  "font-src 'self'",
  "manifest-src 'self'",
  "connect-src 'self' https:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self' https:",
  "require-trusted-types-for 'script'",
]);

export function appSecurityHeaders(origin) {
  const { protocol } = new URL(origin);
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error('Unsupported app origin');
  return { 'Content-Security-Policy-Report-Only': appCspDirectives.join('; ') };
}
