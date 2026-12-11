import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { BackendConfig } from './config';

const BLOCKED_PATH_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
]);

const BLOCKED_BASENAMES_EXACT = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.keystore',
  '.jks',
  '.crt',
  '.cer',
  '.der',
  '.kdbx',
]);

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9._@+\-()[\] ]+$/;

export function scrubSensitiveText(input: string, extraSecret?: string): string {
  if (!input || typeof input !== 'string') return '';
  let out = input;
  if (extraSecret && extraSecret.length >= 6) {
    out = out.split(extraSecret).join('[REDACTED]');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(/token\s+[A-Za-z0-9\-._~+/]+=*/gi, 'token [REDACTED]');
  out = out.replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/github_pat_[A-Za-z0-9_]{16,}/g, '[REDACTED_GH_PAT]');
  out = out.replace(/AIza[0-9A-Za-z\-_]{25,}/g, '[REDACTED_KEY]');
  return out;
}

export function isSensitiveOrIgnoredPath(relPosixPath: string): boolean {
  const clean = (relPosixPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return false;

  const segments = clean.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();

    if (BLOCKED_PATH_SEGMENTS.has(lower)) {
      return true;
    }
    if (lower === 'build' && i > 0 && segments[i - 1].toLowerCase() === 'app') {
      return true;
    }
    if (lower === '.env' || lower.startsWith('.env.')) {
      return true;
    }
    if (BLOCKED_BASENAMES_EXACT.has(lower)) {
      return true;
    }
    if (lower.includes('secret') && (lower.endsWith('.json') || lower.endsWith('.yaml') || lower.endsWith('.yml'))) {
      return true;
    }
    if (lower === 'credentials.json' || lower === 'service-account.json' || lower === 'serviceaccount.json') {
      return true;
    }
  }

  const baseLower = segments[segments.length - 1].toLowerCase();
  const ext = path.posix.extname(baseLower);
  if (ext && BLOCKED_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

export function validateRepoPath(
  rawPath: unknown,
  options: { allowEmpty?: boolean } = {}
): { valid: true; normalized: string } | { valid: false; error: string } {
  if (rawPath === undefined || rawPath === null || rawPath === '') {
    if (options.allowEmpty) {
      return { valid: true, normalized: '' };
    }
    return { valid: false, error: 'Repository file path is required.' };
  }

  if (typeof rawPath !== 'string') {
    return { valid: false, error: 'Repository path must be a string.' };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    if (options.allowEmpty) {
      return { valid: true, normalized: '' };
    }
    return { valid: false, error: 'Repository file path cannot be empty.' };
  }

  if (trimmed.length > 300) {
    return { valid: false, error: 'Repository path exceeds maximum length of 300 characters.' };
  }

  if (/[\0\r\n\t]/.test(trimmed) || trimmed.includes('\\')) {
    return { valid: false, error: 'Repository path contains forbidden characters.' };
  }

  if (/^[a-zA-Z]+:\/\//.test(trimmed) || trimmed.startsWith('/') || trimmed.includes('?') || trimmed.includes('#')) {
    return { valid: false, error: 'Absolute paths, URL schemes, and query strings are not permitted.' };
  }

  const collapsed = trimmed.replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!collapsed || collapsed === '.') {
    if (options.allowEmpty) {
      return { valid: true, normalized: '' };
    }
    return { valid: false, error: 'A concrete file path inside the repository is required.' };
  }

  const segments = collapsed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { valid: false, error: 'Path traversal segments ("." or "..") are prohibited.' };
    }
    if (!SAFE_SEGMENT_REGEX.test(seg)) {
      return { valid: false, error: `Invalid character in repository path segment "${seg}".` };
    }
  }

  const normalized = segments.join('/');
  if (isSensitiveOrIgnoredPath(normalized)) {
    return { valid: false, error: `Access to restricted path "${normalized}" is prohibited.` };
  }

  return { valid: true, normalized };
}

export async function resolveConfinedLocalPath(
  rootDir: string,
  relPosixPath: string
): Promise<{ valid: true; fullPath: string; realRoot: string } | { valid: false; error: string }> {
  const realRoot = await fs.realpath(rootDir);
  if (!relPosixPath) {
    return { valid: true, fullPath: realRoot, realRoot };
  }

  const targetSegments = relPosixPath.split('/').filter(Boolean);
  const candidate = path.resolve(realRoot, ...targetSegments);

  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    return { valid: false, error: 'Resolved path escapes the repository root.' };
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(candidate);
  } catch {
    return { valid: false, error: `Path "${relPosixPath}" was not found.` };
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    return { valid: false, error: 'Symbolic link target escapes the repository root.' };
  }

  return { valid: true, fullPath: realTarget, realRoot };
}

export function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

export function evaluateCors(
  req: IncomingMessage,
  cfg: BackendConfig
): { allowed: boolean; origin?: string } {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) {
    // Non-browser client (e.g. curl / server-to-server health probe)
    return { allowed: true };
  }
  const normalized = rawOrigin.trim().replace(/\/+$/, '').toLowerCase();
  if (cfg.corsAllowedOrigins.includes(normalized)) {
    return { allowed: true, origin: rawOrigin.trim() };
  }
  return { allowed: false, origin: rawOrigin.trim() };
}

export function applyCorsHeaders(res: ServerResponse, origin?: string): void {
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Access-Control-Max-Age', '600');
}

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  public check(key: string): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) || [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.hits.set(key, active);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    active.push(now);
    this.hits.set(key, active);

    // Occasional prune to bound map memory
    if (this.hits.size > 500) {
      for (const [k, list] of this.hits.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          this.hits.delete(k);
        }
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSeconds: 0,
    };
  }
}

export function getClientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}
