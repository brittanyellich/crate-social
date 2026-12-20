// Replace-on-revision for the DO-managed workspace container.
//
// DO-managed containers do not join Worker rollouts: the image is chosen at
// container.start(), so a container that is already running keeps serving the
// old image after a deploy. The decision to replace it is made only from
// Durable Object storage (startedRevision vs env.WORKSPACE_REVISION). The
// container's X-Crate-Container-Revision header is used only to verify the
// result and alert; it never causes a restart.

export const SIGTERM = 15;
export const DRAIN_MS = 10_000;
export const STOP_GRACE_MS = 10_000;
export const REVISION_HEADER = 'X-Crate-Container-Revision';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Logs carry only the error name: messages can hold internal or request data.
export const errorName = error => typeof error?.name === 'string' ? error.name.slice(0, 64) : 'unknown';

export function workspaceRevision(env) {
  const value = env?.WORKSPACE_REVISION;
  return typeof value === 'string' && value ? value : 'local';
}

// GET and HEAD keep the original start-up retry, and also retry a connection
// dropped while the old container stops ("Network connection lost." is the
// workerd error; @cloudflare/containers 0.3.7 lib/container.js treats it as
// "Container suddenly disconnected, try again"). Anything else is retried only
// when the error says the connection was never made, so a POST that reached
// the server (e.g. /api/operations) is never sent twice.
const STARTING = /not listening|connect|refused/i;
const DROPPED = /network connection lost|disconnected|connection reset|reset by peer|ECONNRESET/i;
const BEFORE_CONNECT = /not listening|connection refused|ECONNREFUSED|failed to connect|unable to connect/i;
const AFTER_CONNECT = /reset|closed|lost|abort|EPIPE|timed? ?out|disconnect/i;

export function retryable(method, error) {
  const message = String(error?.message ?? '');
  if (method === 'GET' || method === 'HEAD') return STARTING.test(message) || DROPPED.test(message);
  return BEFORE_CONNECT.test(message) && !AFTER_CONNECT.test(message);
}

export class ContainerLifecycle {
  constructor({ container, storage, revision, startContainer, port, log = console,
    drainMs = DRAIN_MS, graceMs = STOP_GRACE_MS, retryMs = 250, pollMs = 25 }) {
    Object.assign(this, { container, storage, revision, startContainer, port, log, drainMs, graceMs, retryMs, pollMs });
    this.inflight = 0;
    this.checked = false;
    this.verifying = false;
    this.replacing = undefined;
  }

  // One shared in-flight promise in front of start(): every fetch and the cron
  // await the same check, so a revision is replaced at most once at a time.
  ensure() {
    if (this.checked && this.container.running) return Promise.resolve();
    return this.replacing ??= this.#ensure().finally(() => { this.replacing = undefined; });
  }

  async #ensure() {
    const container = this.container;
    if (container.running) {
      const state = await this.storage.get(['startedRevision', 'replacedFor']);
      const started = state.get('startedRevision');
      if (started !== this.revision) {
        if (state.get('replacedFor') === this.revision) {
          // Already replaced once for this revision: keep serving, never loop.
          this.log.warn?.('CRATE_CONTAINER_REPLACE_SKIPPED', { revision: this.revision });
        } else {
          // Recorded before stopping, so a failure below cannot cause a second try.
          await this.storage.put('replacedFor', this.revision);
          this.verifying = true;
          await this.#stop();
        }
      }
    }
    if (!container.running) {
      await this.storage.put('startedRevision', this.revision);
      await this.startContainer();
    }
    this.checked = true;
  }

  async #stop() {
    const container = this.container;
    const deadline = Date.now() + this.drainMs;
    while (this.inflight > 0 && Date.now() < deadline) await sleep(this.pollMs);
    if (this.inflight > 0) this.log.warn?.('CRATE_CONTAINER_DRAIN_TIMEOUT', { inflight: this.inflight });
    // SIGTERM lets server.mjs close gracefully; destroy() only if it has not
    // exited within the grace period.
    let exited;
    try { exited = container.monitor().then(() => true, () => true); } catch { exited = Promise.resolve(false); }
    try { container.signal(SIGTERM); } catch (error) {
      this.log.warn?.('CRATE_CONTAINER_SIGNAL_FAILED', { name: errorName(error) });
    }
    const stopped = await Promise.race([exited, sleep(this.graceMs).then(() => false)]);
    if (!stopped || container.running) await container.destroy();
  }

  check(response) {
    if (!this.verifying) return;
    this.verifying = false;
    const seen = response.headers.get(REVISION_HEADER);
    if (seen !== this.revision) {
      this.log.warn?.('CRATE_CONTAINER_REVISION_MISMATCH', {
        expected: this.revision,
        header: /^(?:[0-9a-f]{7,40}|local)$/.test(seen ?? '') ? seen : 'invalid',
      });
    }
  }

  async fetch(request) {
    await this.ensure();
    this.inflight++;
    try {
      // Buffer the body so a retry during container start can resend it.
      const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
      for (let attempt = 0; ; attempt++) {
        try {
          const port = this.container.getTcpPort(this.port);
          const response = await port.fetch(new Request(request.url.replace(/^https:/, 'http:'),
            { method: request.method, headers: request.headers, body, redirect: 'manual' }));
          this.check(response);
          return response;
        } catch (error) {
          if (attempt >= 40 || !retryable(request.method, error)) throw error;
          await sleep(this.retryMs);
        }
      }
    } finally {
      this.inflight--;
    }
  }
}
