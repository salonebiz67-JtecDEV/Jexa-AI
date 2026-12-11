import { LocalConfigManager } from '../../shared/config/local-config';

export type SourceBackendConnectionState =
  | 'not_configured'
  | 'connected'
  | 'unavailable'
  | 'error';

export interface SourceBackendStatus {
  state: SourceBackendConnectionState;
  serverUrl: string;
  configured: boolean;
  reachable: boolean;
  repoConfigured: boolean;
  mode?: 'github' | 'local' | 'unconfigured';
  repository?: string | null;
  branch?: string;
  capabilities?: string[];
  latencyMs?: number;
  lastCheckedAt?: number;
  lastError?: string;
}

export interface SourceBackendRequestResult<T = any> {
  ok: boolean;
  data?: T;
  statusCode?: number;
  code?: string;
  error?: string;
}

const HEALTH_CACHE_TTL_MS = 8_000;
const HEALTH_TIMEOUT_MS = 3_500;
const FORCE_HEALTH_TIMEOUT_MS = 8_000;
const SOURCE_CALL_TIMEOUT_MS = 12_000;

let cachedUrl = '';
let cachedStatus: SourceBackendStatus = {
  state: 'not_configured',
  serverUrl: '',
  configured: false,
  reachable: false,
  repoConfigured: false,
};
let pendingHealthCheck: Promise<SourceBackendStatus> | null = null;
const statusListeners = new Set<(status: SourceBackendStatus) => void>();

function emitStatus(next: SourceBackendStatus): void {
  cachedStatus = next;
  statusListeners.forEach((fn) => {
    try {
      fn(next);
    } catch {
      // Ignore subscriber UI errors
    }
  });
}

export function normalizeSourceServerUrl(
  rawUrl: string
): { valid: true; url: string } | { valid: false; error: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Server URL cannot be empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Enter a valid URL starting with http:// or https://.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only http:// and https:// URLs are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Server URL must not contain embedded credentials.' };
  }

  if (parsed.search || parsed.hash) {
    return { valid: false, error: 'Enter the base server URL without query strings or fragments.' };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const cleanUrl = `${parsed.protocol}//${parsed.host}${normalizedPath === '/' ? '' : normalizedPath}`;
  return { valid: true, url: cleanUrl };
}

function getConfiguredServerUrlRaw(): string {
  return (LocalConfigManager.get('JEXA_SOURCE_SERVER_URL') || '').trim();
}

export const SourceBackendService = {
  subscribe(listener: (status: SourceBackendStatus) => void): () => void {
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  },

  invalidateCache(): void {
    cachedUrl = '';
    pendingHealthCheck = null;
    const raw = getConfiguredServerUrlRaw();
    if (!raw) {
      emitStatus({
        state: 'not_configured',
        serverUrl: '',
        configured: false,
        reachable: false,
        repoConfigured: false,
      });
      return;
    }
    const norm = normalizeSourceServerUrl(raw);
    if (!norm.valid) {
      emitStatus({
        state: 'error',
        serverUrl: raw,
        configured: true,
        reachable: false,
        repoConfigured: false,
        lastCheckedAt: Date.now(),
        lastError: norm.error,
      });
      return;
    }
    emitStatus({
      state: 'unavailable',
      serverUrl: norm.url,
      configured: true,
      reachable: false,
      repoConfigured: false,
      lastError: 'Connection not yet verified for updated server URL.',
    });
  },

  getCachedStatus(): SourceBackendStatus {
    const raw = getConfiguredServerUrlRaw();
    if (!raw) {
      return {
        state: 'not_configured',
        serverUrl: '',
        configured: false,
        reachable: false,
        repoConfigured: false,
      };
    }
    const norm = normalizeSourceServerUrl(raw);
    if (!norm.valid) {
      return {
        state: 'error',
        serverUrl: raw,
        configured: true,
        reachable: false,
        repoConfigured: false,
        lastError: norm.error,
      };
    }
    if (cachedUrl !== norm.url) {
      return {
        state: 'unavailable',
        serverUrl: norm.url,
        configured: true,
        reachable: false,
        repoConfigured: false,
        lastError: 'Not checked yet.',
      };
    }
    return cachedStatus;
  },

  async checkHealth(force = false): Promise<SourceBackendStatus> {
    const raw = getConfiguredServerUrlRaw();
    if (!raw) {
      cachedUrl = '';
      const unconfigured: SourceBackendStatus = {
        state: 'not_configured',
        serverUrl: '',
        configured: false,
        reachable: false,
        repoConfigured: false,
      };
      emitStatus(unconfigured);
      return unconfigured;
    }

    const norm = normalizeSourceServerUrl(raw);
    if (!norm.valid) {
      cachedUrl = raw;
      const errStatus: SourceBackendStatus = {
        state: 'error',
        serverUrl: raw,
        configured: true,
        reachable: false,
        repoConfigured: false,
        lastCheckedAt: Date.now(),
        lastError: norm.error,
      };
      emitStatus(errStatus);
      return errStatus;
    }

    const url = norm.url;
    if (
      !force &&
      cachedUrl === url &&
      cachedStatus.lastCheckedAt &&
      Date.now() - cachedStatus.lastCheckedAt < HEALTH_CACHE_TTL_MS
    ) {
      return cachedStatus;
    }

    if (pendingHealthCheck && cachedUrl === url && !force) {
      return pendingHealthCheck;
    }

    cachedUrl = url;
    const run = (async (): Promise<SourceBackendStatus> => {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timeoutMs = force ? FORCE_HEALTH_TIMEOUT_MS : HEALTH_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(`${url}/health`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        const latencyMs = Date.now() - startedAt;

        if (!res.ok) {
          let errMsg = `Source server returned HTTP ${res.status}.`;
          try {
            const payload = await res.json();
            if (payload?.error) errMsg = String(payload.error);
          } catch {
            // ignore non-json response
          }
          const state: SourceBackendConnectionState = res.status >= 500 ? 'unavailable' : 'error';
          const status: SourceBackendStatus = {
            state,
            serverUrl: url,
            configured: true,
            reachable: false,
            repoConfigured: false,
            latencyMs,
            lastCheckedAt: Date.now(),
            lastError: errMsg,
          };
          emitStatus(status);
          return status;
        }

        let data: any = null;
        try {
          data = await res.json();
        } catch {
          const status: SourceBackendStatus = {
            state: 'error',
            serverUrl: url,
            configured: true,
            reachable: true,
            repoConfigured: false,
            latencyMs,
            lastCheckedAt: Date.now(),
            lastError: 'Endpoint did not return valid JSON health metadata.',
          };
          emitStatus(status);
          return status;
        }

        if (data?.service !== 'jexa-source-server' || data?.status !== 'ok') {
          const status: SourceBackendStatus = {
            state: 'error',
            serverUrl: url,
            configured: true,
            reachable: true,
            repoConfigured: false,
            latencyMs,
            lastCheckedAt: Date.now(),
            lastError: 'URL responded, but is not a valid Jexa Source Server instance.',
          };
          emitStatus(status);
          return status;
        }

        const repoConfigured = Boolean(data?.configured);
        if (!repoConfigured) {
          const status: SourceBackendStatus = {
            state: 'error',
            serverUrl: url,
            configured: true,
            reachable: true,
            repoConfigured: false,
            mode: data?.mode || 'unconfigured',
            repository: data?.repository ?? null,
            branch: data?.branch,
            capabilities: Array.isArray(data?.capabilities) ? data.capabilities : [],
            latencyMs,
            lastCheckedAt: Date.now(),
            lastError:
              'Server is online, but no repository or branch is configured on the server.',
          };
          emitStatus(status);
          return status;
        }

        const connectedStatus: SourceBackendStatus = {
          state: 'connected',
          serverUrl: url,
          configured: true,
          reachable: true,
          repoConfigured: true,
          mode: data.mode,
          repository: data.repository ?? null,
          branch: data.branch,
          capabilities: Array.isArray(data?.capabilities) ? data.capabilities : [],
          latencyMs,
          lastCheckedAt: Date.now(),
        };
        emitStatus(connectedStatus);
        return connectedStatus;
      } catch (err: any) {
        const isTimeout = err?.name === 'AbortError';
        const status: SourceBackendStatus = {
          state: 'unavailable',
          serverUrl: url,
          configured: true,
          reachable: false,
          repoConfigured: false,
          latencyMs: Date.now() - startedAt,
          lastCheckedAt: Date.now(),
          lastError: isTimeout
            ? 'Connection to Jexa Source Server timed out.'
            : 'Jexa Source Server is offline or unreachable from this device.',
        };
        emitStatus(status);
        return status;
      } finally {
        clearTimeout(timer);
        pendingHealthCheck = null;
      }
    })();

    pendingHealthCheck = run;
    return run;
  },

  async requestSourceJson<T>(pathWithQuery: string): Promise<SourceBackendRequestResult<T>> {
    const raw = getConfiguredServerUrlRaw();
    if (!raw) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        error: 'Jexa Source Server URL is not configured in Variables.',
      };
    }

    const norm = normalizeSourceServerUrl(raw);
    if (!norm.valid) {
      return {
        ok: false,
        code: 'INVALID_URL',
        error: norm.error,
      };
    }

    const url = norm.url;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOURCE_CALL_TIMEOUT_MS);

    try {
      const res = await fetch(`${url}${pathWithQuery}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      if (!res.ok) {
        const errMsg = payload?.error || `Source server returned HTTP ${res.status}.`;
        const code = payload?.code || `HTTP_${res.status}`;

        // Update connectivity state for server-level errors (do not flip offline for bad file paths like 400/404)
        if (res.status >= 502 || res.status === 403 || code === 'REPO_UNCONFIGURED') {
          cachedUrl = url;
          emitStatus({
            ...cachedStatus,
            state: res.status >= 502 ? 'unavailable' : 'error',
            serverUrl: url,
            configured: true,
            reachable: res.status !== 502 && res.status !== 503 && res.status !== 504,
            repoConfigured: code === 'REPO_UNCONFIGURED' ? false : cachedStatus.repoConfigured,
            lastCheckedAt: Date.now(),
            lastError: errMsg,
          });
        }

        return {
          ok: false,
          statusCode: res.status,
          code,
          error: errMsg,
        };
      }

      if (cachedUrl !== url || cachedStatus.state !== 'connected') {
        cachedUrl = url;
        emitStatus({
          state: 'connected',
          serverUrl: url,
          configured: true,
          reachable: true,
          repoConfigured: true,
          lastCheckedAt: Date.now(),
        });
      }

      return { ok: true, statusCode: res.status, data: payload as T };
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      const errMsg = isTimeout
        ? 'Source server request timed out.'
        : 'Jexa Source Server is offline or unreachable.';
      cachedUrl = url;
      emitStatus({
        state: 'unavailable',
        serverUrl: url,
        configured: true,
        reachable: false,
        repoConfigured: false,
        lastCheckedAt: Date.now(),
        lastError: errMsg,
      });
      return {
        ok: false,
        code: isTimeout ? 'TIMEOUT' : 'BACKEND_UNAVAILABLE',
        error: errMsg,
      };
    } finally {
      clearTimeout(timer);
    }
  },

  async getRepoInfo(): Promise<SourceBackendRequestResult> {
    return this.requestSourceJson('/api/source/info');
  },

  async listSourceFiles(params: {
    path?: string;
    depth?: number;
    extension?: string;
    limit?: number;
  } = {}): Promise<SourceBackendRequestResult> {
    const qs = new URLSearchParams();
    if (params.path) qs.set('path', params.path);
    if (typeof params.depth === 'number') qs.set('depth', String(params.depth));
    if (params.extension) qs.set('extension', params.extension);
    if (typeof params.limit === 'number') qs.set('limit', String(params.limit));
    const query = qs.toString();
    return this.requestSourceJson(`/api/source/tree${query ? `?${query}` : ''}`);
  },

  async readSourceFile(params: {
    path: string;
    startLine?: number;
    endLine?: number;
  }): Promise<SourceBackendRequestResult> {
    const qs = new URLSearchParams();
    qs.set('path', params.path || '');
    if (typeof params.startLine === 'number') qs.set('startLine', String(params.startLine));
    if (typeof params.endLine === 'number') qs.set('endLine', String(params.endLine));
    return this.requestSourceJson(`/api/source/file?${qs.toString()}`);
  },

  async searchCode(params: {
    query: string;
    path?: string;
    extension?: string;
    caseSensitive?: boolean;
    limit?: number;
  }): Promise<SourceBackendRequestResult> {
    const qs = new URLSearchParams();
    qs.set('query', params.query || '');
    if (params.path) qs.set('path', params.path);
    if (params.extension) qs.set('extension', params.extension);
    if (typeof params.caseSensitive === 'boolean') {
      qs.set('caseSensitive', params.caseSensitive ? 'true' : 'false');
    }
    if (typeof params.limit === 'number') qs.set('limit', String(params.limit));
    return this.requestSourceJson(`/api/source/search?${qs.toString()}`);
  },
};
