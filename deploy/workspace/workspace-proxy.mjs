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

export const STUB_RETRY_MS = 300;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// One more attempt only for a bodiless GET/HEAD and a transient, non-overload
// Durable Object error (.retryable / .overloaded, Cloudflare's DO error
// properties: developers.cloudflare.com/durable-objects/best-practices/error-handling/).
// A fresh stub is used per attempt, as those docs advise.
const canRetry = request => (request.method === 'GET' || request.method === 'HEAD') && request.body === null;
const transient = error => error?.retryable === true && error?.overloaded !== true;

export async function proxyWorkspace(request, env, log = console, wait = delay) {
  const retry = canRetry(request);
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await env.WORKSPACE.getByName('crate').fetch(retry && attempt === 0 ? request.clone() : request);
      break;
    } catch (error) {
      // Only the error name, two booleans and a fixed code: never the message or request data.
      log.warn?.(UNAVAILABLE_CODE, { name: errorName(error), retryable: error?.retryable === true, overloaded: error?.overloaded === true });
      if (attempt >= 1 || !retry || !transient(error)) return unavailable(env);
      await wait(STUB_RETRY_MS);
    }
  }
  return secure(response, env);
}
