// Public request path to the workspace Durable Object. Anything that still
// throws during a container replace (ensure() rejecting, a dropped connection
// on a non-idempotent request, retries running out, the stub itself throwing)
// becomes a short 503 instead of an uncaught exception (Cloudflare 1101).
import { errorName } from './container-lifecycle.mjs';

export const UNAVAILABLE_CODE = 'CRATE_WORKSPACE_UNAVAILABLE';

const revisionOf = env => env?.WORKSPACE_REVISION ?? 'local';

function secure(response, env) {
  const out = new Response(response.body, response);
  out.headers.set('X-Crate-Workspace-Revision', revisionOf(env));
  out.headers.set('Strict-Transport-Security', 'max-age=31536000');
  out.headers.set('X-Content-Type-Options', 'nosniff');
  if (!out.headers.has('Referrer-Policy')) out.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!out.headers.has('Content-Security-Policy')) out.headers.set('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
  return out;
}

export function unavailable(env) {
  return secure(new Response('Workspace is restarting. Try again shortly.\n', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '2', 'Cache-Control': 'no-store' },
  }), env);
}

export async function proxyWorkspace(request, env, log = console) {
  let response;
  try {
    response = await env.WORKSPACE.getByName('crate').fetch(request);
  } catch (error) {
    // Only the error name and a fixed code: never the message or request data.
    log.warn?.(UNAVAILABLE_CODE, { name: errorName(error) });
    return unavailable(env);
  }
  return secure(response, env);
}
