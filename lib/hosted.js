/**
 * Bridge to PocketPMO's hosted MCP server (mcp.pocketpmo.com).
 *
 * The stdio server forwards PocketPMO calculations here when an API key is
 * configured, so the numbers come from PocketPMO's own engine and its
 * paid-plan check, not from a local copy (plan §6.3).
 *
 * Wire: MCP 2025-06-18 Streamable HTTP, one JSON-RPC message per POST. The
 * API key travels only in the Authorization header; it is never put in a
 * payload, an error message or a log line. Redirects are refused, and plain
 * http is allowed only for a loopback host (tests, local development).
 *
 * Retries follow the shared contract's retry policy
 * (contract/retry-policy.json): only -32004 ENGINE_TIMEOUT, -32500
 * SERVICE_UNAVAILABLE and transport failures, after 500, 1500 and 3500 ms,
 * with a 15 s limit per attempt. Compute tools are idempotent and unbilled,
 * so a retry is always safe.
 */

export const DEFAULT_ENDPOINT = 'https://mcp.pocketpmo.com/mcp';
export const PROTOCOL_VERSION = '2025-06-18';
export const RETRY_DELAYS_MS = Object.freeze([500, 1500, 3500]);
export const ATTEMPT_TIMEOUT_MS = 15000;
/** Longest server retry hint the bridge waits for (the policy's largest backoff); past it, it gives up. */
export const MAX_RETRY_HINT_MS = 3500;
const RETRYABLE_CODES = new Set([-32004, -32500]);
const ORG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
// Org-prefixed keys (the same convention Waffle reads): ppmo_live_<org>__<secret>.
const ORG_KEY_RE = /^ppmo_(?:live|test)_([A-Za-z0-9][A-Za-z0-9._:-]{0,63})__/;

/** A hosted call that failed; `message` is safe to show (no key, no payload). */
export class HostedError extends Error {
  constructor(message, { code = null, name = 'HOSTED_ERROR', data = {} } = {}) {
    super(message);
    this.name = 'HostedError';
    this.code = code;
    this.errorName = name;
    this.data = data;
  }
}

const isLoopback = (host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';

/**
 * Bridge settings from the environment, or null when no API key is set
 * (the server then runs its deprecated local calculators).
 * Throws HostedError for a key or endpoint that is set but unusable, so a
 * misconfiguration is reported instead of silently computing locally.
 */
export function bridgeConfig(env = process.env) {
  const apiKey = String(env.PPMO_API_KEY ?? '').trim();
  if (!apiKey) return null;
  const endpoint = String(env.PPMO_ENDPOINT ?? '').trim() || DEFAULT_ENDPOINT;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HostedError('PPMO_ENDPOINT is not a valid URL', { name: 'CONFIG' });
  }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))) {
    throw new HostedError('PPMO_ENDPOINT must be https (plain http only for a loopback host)', { name: 'CONFIG' });
  }
  const organizationId = String(env.PPMO_ORGANIZATION_ID ?? '').trim() || ORG_KEY_RE.exec(apiKey)?.[1] || '';
  if (!ORG_ID_RE.test(organizationId)) {
    throw new HostedError('set PPMO_ORGANIZATION_ID (or use an organization-prefixed PocketPMO API key)', { name: 'CONFIG' });
  }
  return { apiKey, endpoint: url.href, organizationId };
}

/** One readable line for an in-band tool error. Never includes the key or submitted values. */
export function describeHostedError(err) {
  if (!(err instanceof HostedError)) return 'PocketPMO hosted call failed';
  const parts = [`PocketPMO ${err.errorName}${err.code !== null ? ` (${err.code})` : ''}: ${err.message}`];
  const d = err.data ?? {};
  if (typeof d.upgrade_url === 'string') parts.push(`upgrade: ${d.upgrade_url}`);
  if (Array.isArray(d.issues) && d.issues.length) {
    parts.push(`issues: ${d.issues.slice(0, 10).map((i) => `${i.path || '/'} ${i.rule}`).join('; ')}`);
  }
  if (Array.isArray(d.cycle)) parts.push(`cycle: ${d.cycle.join(' -> ')}`);
  return parts.join(' — ');
}

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{ config: {apiKey:string, endpoint:string, organizationId:string},
 *           fetchImpl?: typeof fetch, sleep?: (ms:number)=>Promise<void>,
 *           clientInfo?: {name:string, version:string} }} options
 */
export function createHostedClient({ config, fetchImpl = globalThis.fetch, sleep = sleepDefault, clientInfo = { name: 'pocketpmo-mcp', version: '0.0.0' } }) {
  let nextId = 1;
  let initialized = null;
  let sessionId = null; // Mcp-Session-Id assigned at initialize, if the server uses sessions

  const transport = (aborted) => new HostedError(aborted ? 'timed out' : 'could not reach PocketPMO', { name: 'TRANSPORT', data: { transport: aborted ? 'timeout' : 'disconnected' } });
  const unreadable = () => new HostedError('PocketPMO sent an answer that could not be read', { name: 'BAD_RESPONSE' });
  const discard = (response) => { response.body?.cancel?.().catch(() => {}); };

  /** The JSON-RPC frame for `id` in an SSE body: events before it (notifications) are skipped. */
  function frameFromSse(text, id) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      let frame;
      try {
        frame = JSON.parse(data);
      } catch {
        continue;
      }
      if (frame && frame.id === id && ('result' in frame || 'error' in frame)) return frame;
    }
    return null;
  }

  async function post(message, { notification = false } = {}) {
    const controller = new AbortController();
    // One deadline for the whole attempt: connecting, headers and the body.
    const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
    try {
      let response;
      try {
        response = await fetchImpl(config.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${config.apiKey}`,
            'MCP-Protocol-Version': PROTOCOL_VERSION,
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          },
          body: JSON.stringify(message),
        });
      } catch {
        throw transport(controller.signal.aborted);
      }
      if (response.status === 401 || response.status === 403) {
        discard(response);
        throw new HostedError('PocketPMO credentials are missing, invalid or revoked', { code: -32006, name: 'UNAUTHORIZED' });
      }
      if (response.status === 404 && sessionId) {
        // The server ended our session: start a new one on the next attempt.
        discard(response);
        sessionId = null;
        initialized = null;
        throw new HostedError('PocketPMO session expired', { name: 'SESSION_EXPIRED' });
      }
      if (response.status === 429) {
        discard(response);
        const seconds = Number(response.headers.get('retry-after'));
        throw new HostedError('PocketPMO is rate limiting this key', {
          name: 'RATE_LIMITED',
          data: Number.isFinite(seconds) && seconds >= 0 ? { retry_after_ms: seconds * 1000 } : {},
        });
      }
      if (response.status >= 500) {
        discard(response);
        throw new HostedError(`PocketPMO answered HTTP ${response.status}`, { name: 'TRANSPORT', data: { transport: 'disconnected' } });
      }
      if (notification) {
        discard(response);
        if (response.status !== 202 && response.status !== 200 && response.status !== 204) {
          throw new HostedError(`PocketPMO refused the initialized notification (HTTP ${response.status})`, { name: 'BAD_RESPONSE' });
        }
        return null;
      }
      if (message.method === 'initialize') {
        const sid = String(response.headers.get('mcp-session-id') ?? '').trim();
        sessionId = sid && sid.length <= 256 && /^[\x21-\x7e]+$/.test(sid) ? sid : null;
      }
      let text;
      try {
        text = await response.text();
      } catch {
        throw transport(controller.signal.aborted);
      }
      let frame;
      const type = String(response.headers.get('content-type') ?? '');
      if (type.includes('text/event-stream')) {
        frame = frameFromSse(text, message.id);
      } else {
        try {
          frame = JSON.parse(text);
        } catch {
          frame = null;
        }
      }
      if (!frame || frame.jsonrpc !== '2.0' || frame.id !== message.id || ('result' in frame) === ('error' in frame)) throw unreadable();
      if (frame.error) {
        const data = frame.error.data && typeof frame.error.data === 'object' ? frame.error.data : {};
        throw new HostedError(String(frame.error.message ?? 'error').slice(0, 200), {
          code: Number.isInteger(frame.error.code) ? frame.error.code : null,
          name: typeof data.error === 'string' ? data.error : 'ERROR',
          data,
        });
      }
      return frame.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function initialize() {
    if (!initialized) {
      initialized = (async () => {
        await post({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo } });
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { notification: true });
      })();
      initialized.catch(() => { initialized = null; });
    }
    return initialized;
  }

  const retryable = (e) => e instanceof HostedError
    && (RETRYABLE_CODES.has(e.code) || e.errorName === 'TRANSPORT' || e.errorName === 'RATE_LIMITED' || e.errorName === 'SESSION_EXPIRED');

  return {
    organizationId: config.organizationId,
    /** Call a hosted tool; resolves to its structuredContent. */
    async callTool(name, args) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await initialize();
          const result = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
          if (result?.isError) throw new HostedError('PocketPMO reported a tool error', { name: 'TOOL_ERROR' });
          const out = result?.structuredContent ?? (() => {
            try { return JSON.parse(result?.content?.[0]?.text ?? ''); } catch { return undefined; }
          })();
          if (!out || typeof out !== 'object') throw unreadable();
          return out;
        } catch (e) {
          if (!retryable(e) || attempt >= RETRY_DELAYS_MS.length) throw e;
          // A server hint is honoured only inside the retry policy's budget:
          // a longer wait (or one a timer cannot hold) ends the retries now.
          const hinted = Number(e.data?.retry_after_ms);
          if (Number.isFinite(hinted) && hinted > MAX_RETRY_HINT_MS) throw e;
          const delay = Number.isFinite(hinted) && hinted > 0 ? Math.max(hinted, RETRY_DELAYS_MS[attempt]) : RETRY_DELAYS_MS[attempt];
          await sleep(delay);
        }
      }
    },
  };
}
