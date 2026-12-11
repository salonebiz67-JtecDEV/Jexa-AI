import path from 'node:path';

export type SourceAccessMode = 'auto' | 'github' | 'local';

export interface BackendConfig {
  port: number;
  host: string;
  nodeEnv: string;
  sourceAccessMode: SourceAccessMode;
  resolvedMode: 'github' | 'local' | 'unconfigured';
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  githubToken: string;
  localRepoRoot: string;
  corsAllowedOrigins: string[];
  allowCapacitorOrigins: boolean;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
}

const DEFAULT_CAPACITOR_ORIGINS = [
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
];

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function parsePositiveInt(val: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'capacitor:'
    ) {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

export function loadBackendConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const port = parsePositiveInt(env.PORT, 4000, 0, 65535);
  const host = (env.HOST || '0.0.0.0').trim() || '0.0.0.0';

  const rawRepoCombined = (env.GITHUB_REPOSITORY || '').trim();
  const [combinedOwner, combinedRepo] = rawRepoCombined.includes('/')
    ? rawRepoCombined.split('/', 2).map((s) => s.trim())
    : ['', ''];

  const githubOwner = (env.GITHUB_OWNER || combinedOwner || '').trim();
  const githubRepo = (env.GITHUB_REPO || combinedRepo || '').trim();
  const githubBranch = (env.GITHUB_BRANCH || 'main').trim() || 'main';
  const githubToken = (env.GITHUB_TOKEN || '').trim();

  const rawMode = (env.SOURCE_ACCESS_MODE || 'auto').trim().toLowerCase();
  const sourceAccessMode: SourceAccessMode =
    rawMode === 'github' || rawMode === 'local' ? rawMode : 'auto';

  const localRepoRootRaw = (env.LOCAL_REPO_ROOT || '').trim();
  const localRepoRoot = localRepoRootRaw ? path.resolve(localRepoRootRaw) : '';

  let resolvedMode: 'github' | 'local' | 'unconfigured' = 'unconfigured';
  if (sourceAccessMode === 'github') {
    resolvedMode = githubOwner && githubRepo ? 'github' : 'unconfigured';
  } else if (sourceAccessMode === 'local') {
    resolvedMode = localRepoRoot ? 'local' : 'unconfigured';
  } else {
    if (githubOwner && githubRepo) {
      resolvedMode = 'github';
    } else if (localRepoRoot) {
      resolvedMode = 'local';
    }
  }

  const originSet = new Set<string>();
  const rawOrigins = [
    env.CORS_ALLOWED_ORIGINS || '',
    env.FRONTEND_URL || '',
  ]
    .join(',')
    .split(',');

  for (const item of rawOrigins) {
    const normalized = normalizeOrigin(item);
    if (normalized) originSet.add(normalized);
  }

  if (nodeEnv !== 'production' && originSet.size === 0) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      originSet.add(devOrigin);
    }
  }

  const allowCapacitorOrigins = (env.ALLOW_CAPACITOR_ORIGINS || 'true').trim().toLowerCase() !== 'false';
  if (allowCapacitorOrigins) {
    for (const capOrigin of DEFAULT_CAPACITOR_ORIGINS) {
      originSet.add(capOrigin);
    }
  }

  return {
    port,
    host,
    nodeEnv,
    sourceAccessMode,
    resolvedMode,
    githubOwner,
    githubRepo,
    githubBranch,
    githubToken,
    localRepoRoot,
    corsAllowedOrigins: Array.from(originSet),
    allowCapacitorOrigins,
    rateLimitMaxRequests: parsePositiveInt(env.RATE_LIMIT_MAX_REQUESTS, 60, 5, 1000),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 1000, 3_600_000),
  };
}
