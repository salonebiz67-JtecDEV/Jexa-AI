import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { type BackendConfig, loadBackendConfig } from './config';
import { createRepoProvider, type RepoProvider, RepoProviderError } from './repoProvider';
import {
  applyCorsHeaders,
  applySecurityHeaders,
  evaluateCors,
  getClientIp,
  scrubSensitiveText,
  SlidingWindowRateLimiter,
} from './security';

export interface SourceServerInstance {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(payload);
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

export function createSourceServer(
  config: BackendConfig = loadBackendConfig(),
  customProvider?: RepoProvider
): http.Server {
  const provider = customProvider || createRepoProvider(config);
  const limiter = new SlidingWindowRateLimiter(config.rateLimitMaxRequests, config.rateLimitWindowMs);

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    applySecurityHeaders(res);

    const cors = evaluateCors(req, config);
    if (!cors.allowed) {
      sendJson(res, 403, {
        error: 'Origin not permitted by server CORS policy.',
        code: 'CORS_ORIGIN_DENIED',
      });
      return;
    }
    applyCorsHeaders(res, cors.origin);

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, {
        error: 'Jexa Source Server is strictly read-only. Only GET and OPTIONS are permitted.',
        code: 'METHOD_NOT_ALLOWED',
      });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.', code: 'INVALID_URL' });
      return;
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    // 1. Health endpoint (fast, no upstream API dependency)
    if (pathname === '/health') {
      const repository =
        config.resolvedMode === 'github'
          ? `${config.githubOwner}/${config.githubRepo}`
          : config.resolvedMode === 'local'
          ? 'local-workspace'
          : null;

      sendJson(res, 200, {
        status: 'ok',
        service: 'jexa-source-server',
        readOnly: true,
        configured: config.resolvedMode !== 'unconfigured',
        mode: config.resolvedMode,
        repository,
        branch: config.githubBranch,
        capabilities: ['list_source_files', 'read_source_file', 'search_code'],
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Apply sliding-window rate limiting to /api/source/* routes
    if (pathname.startsWith('/api/source')) {
      const clientIp = getClientIp(req);
      const rate = limiter.check(clientIp);
      res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        sendJson(res, 429, {
          error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.`,
          code: 'RATE_LIMITED',
        });
        return;
      }
    }

    try {
      if (pathname === '/api/source/info') {
        const info = await provider.getInfo();
        sendJson(res, 200, info);
        return;
      }

      if (pathname === '/api/source/tree') {
        const data = await provider.listSourceFiles({
          path: url.searchParams.get('path') || undefined,
          depth: parseOptionalInt(url.searchParams.get('depth')),
          extension: url.searchParams.get('extension') || undefined,
          limit: parseOptionalInt(url.searchParams.get('limit')),
        });
        sendJson(res, 200, data);
        return;
      }

      if (pathname === '/api/source/file') {
        const filePath = url.searchParams.get('path') || '';
        const data = await provider.readSourceFile({
          path: filePath,
          startLine: parseOptionalInt(url.searchParams.get('startLine')),
          endLine: parseOptionalInt(url.searchParams.get('endLine')),
        });
        sendJson(res, 200, data);
        return;
      }

      if (pathname === '/api/source/search') {
        const query = url.searchParams.get('query') || '';
        const caseParam = (url.searchParams.get('caseSensitive') || '').trim().toLowerCase();
        const data = await provider.searchCode({
          query,
          path: url.searchParams.get('path') || undefined,
          extension: url.searchParams.get('extension') || undefined,
          caseSensitive: caseParam === 'true' || caseParam === '1',
          limit: parseOptionalInt(url.searchParams.get('limit')),
        });
        sendJson(res, 200, data);
        return;
      }

      sendJson(res, 404, {
        error: `Endpoint "${pathname}" does not exist on Jexa Source Server.`,
        code: 'NOT_FOUND',
      });
    } catch (err: any) {
      if (err instanceof RepoProviderError) {
        sendJson(res, err.statusCode, {
          error: scrubSensitiveText(err.message, config.githubToken),
          code: err.code,
        });
        return;
      }
      const safeMsg = scrubSensitiveText(
        err?.message || 'Unexpected internal server error.',
        config.githubToken
      );
      sendJson(res, 500, {
        error: safeMsg,
        code: 'INTERNAL_ERROR',
      });
    }
  });

  return server;
}

export async function startSourceServer(
  config: BackendConfig = loadBackendConfig()
): Promise<SourceServerInstance> {
  const server = createSourceServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;

  return {
    server,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (typeof require !== 'undefined' && require.main === module) {
  const config = loadBackendConfig();
  void startSourceServer(config)
    .then((inst) => {
      console.log(
        `[jexa-source-server] listening on http://${config.host}:${inst.port} (mode=${config.resolvedMode}, branch=${config.githubBranch}, readOnly=true)`
      );
    })
    .catch((err) => {
      console.error('[jexa-source-server] failed to start:', err?.message || err);
      process.exit(1);
    });
}
