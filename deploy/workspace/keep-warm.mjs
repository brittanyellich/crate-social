import { errorName } from './container-lifecycle.mjs';

// Cron keep-warm: a cheap, unauthenticated GET through the workspace Durable
// Object so the container is started (or kept running) before a user arrives.
export const KEEP_WARM_URL = 'https://crate.social/oauth/client-metadata.json';

export async function keepWarm(env, log = console) {
  try {
    const response = await env.WORKSPACE.getByName('crate').fetch(new Request(KEEP_WARM_URL));
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    log.warn?.('keep-warm ping failed', { name: errorName(error) });
    return 0;
  }
}

// Keep the container running for a while after the Durable Object goes idle.
// Without this it stops shortly after the last request; with it, the 5-minute
// cron always lands inside the window, so the container stays up.
export const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

export async function holdContainer(container, log = console) {
  if (typeof container?.setInactivityTimeout !== 'function') return false;
  try {
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    return true;
  } catch (error) {
    log.warn?.('setInactivityTimeout failed', { name: errorName(error) });
    return false;
  }
}
