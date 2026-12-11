import fs from 'node:fs/promises';
import path from 'node:path';
import type { BackendConfig } from './config';
import {
  isSensitiveOrIgnoredPath,
  resolveConfinedLocalPath,
  scrubSensitiveText,
  validateRepoPath,
} from './security';

export interface RepoTreeEntry {
  path: string;
  type: 'dir' | 'file';
  size: number;
}

export interface RepoInfoResult {
  configured: boolean;
  mode: 'github' | 'local' | 'unconfigured';
  repository: string | null;
  branch: string;
  readOnly: true;
  capabilities: string[];
  topDirectories: string[];
  totalFiles?: number;
}

export interface ListSourceFilesOptions {
  path?: string;
  depth?: number;
  extension?: string;
  limit?: number;
}

export interface ListSourceFilesResult {
  basePath: string;
  branch: string;
  mode: 'github' | 'local';
  totalMatched: number;
  returnedCount: number;
  truncated: boolean;
  directories: string[];
  files: Array<{ path: string; size: number; extension: string }>;
  extensionBreakdown: Record<string, number>;
}

export interface ReadSourceFileOptions {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface ReadSourceFileResult {
  path: string;
  branch: string;
  extension: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  sizeBytes: number;
  truncated: boolean;
  lines: Array<{ lineNumber: number; content: string }>;
  content: string;
}

export interface SearchCodeOptions {
  query: string;
  path?: string;
  extension?: string;
  caseSensitive?: boolean;
  limit?: number;
}

export interface CodeSearchMatch {
  file: string;
  lineNumber: number;
  line: string;
  matchType: 'definition' | 'error' | 'match';
  contextBefore?: string;
  contextAfter?: string;
}

export interface SearchCodeResult {
  query: string;
  branch: string;
  scopePath: string;
  totalMatches: number;
  filesScanned: number;
  truncated: boolean;
  matches: CodeSearchMatch[];
}

export class RepoProviderError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'RepoProviderError';
  }
}

const MAX_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const MAX_SEARCH_FILES = 100;
const MAX_TREE_ENTRIES = 3000;
const CACHE_TTL_MS = 30_000;
const GITHUB_TIMEOUT_MS = 12_000;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar',
  '.jar', '.apk', '.aab', '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.pcm',
  '.db', '.sqlite', '.sqlite3',
]);

function normalizeExtensionFilter(ext?: string): string {
  if (!ext || typeof ext !== 'string') return '';
  const cleaned = ext.trim().toLowerCase();
  if (!cleaned) return '';
  return cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function isLikelyBinary(relPath: string, contentOrBuffer: Buffer | string): boolean {
  const ext = path.posix.extname(relPath.toLowerCase());
  if (ext && BINARY_EXTENSIONS.has(ext)) return true;
  if (typeof contentOrBuffer === 'string') {
    return contentOrBuffer.slice(0, 4096).includes('\0');
  }
  const sampleLen = Math.min(contentOrBuffer.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (contentOrBuffer[i] === 0) return true;
  }
  return false;
}

function classifyCodeMatch(line: string): 'definition' | 'error' | 'match' {
  const trimmed = line.trim();
  if (
    /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|def|func|fn)\s+[A-Za-z0-9_$]+/.test(
      trimmed
    ) ||
    /^(?:public|private|protected)\s+(?:async\s+)?[A-Za-z0-9_$]+\s*\(/.test(trimmed)
  ) {
    return 'definition';
  }
  if (/\b(?:throw\s+new|catch\s*\(|Error\(|statusCode|errorMessage|stderr)\b/.test(trimmed)) {
    return 'error';
  }
  return 'match';
}

function encodeGithubPath(relPosix: string): string {
  return relPosix
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export interface RepoProvider {
  getInfo(): Promise<RepoInfoResult>;
  listSourceFiles(options?: ListSourceFilesOptions): Promise<ListSourceFilesResult>;
  readSourceFile(options: ReadSourceFileOptions): Promise<ReadSourceFileResult>;
  searchCode(options: SearchCodeOptions): Promise<SearchCodeResult>;
}

export function createRepoProvider(config: BackendConfig): RepoProvider {
  let cachedTree: { fetchedAt: number; entries: RepoTreeEntry[] } | null = null;
  const cachedFiles = new Map<string, { fetchedAt: number; content: string; sizeBytes: number }>();

  function getActiveMode(): 'github' | 'local' {
    if (config.resolvedMode === 'unconfigured') {
      throw new RepoProviderError(
        'Repository access is not configured on this server. Set GITHUB_REPOSITORY (or GITHUB_OWNER + GITHUB_REPO) or LOCAL_REPO_ROOT.',
        503,
        'REPO_UNCONFIGURED'
      );
    }
    return config.resolvedMode;
  }

  async function githubFetchJson(apiUrl: string): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'jexa-source-server/1.0',
    };
    if (config.githubToken) {
      headers.Authorization = `Bearer ${config.githubToken}`;
    }

    try {
      const res = await fetch(apiUrl, { method: 'GET', headers, signal: controller.signal });
      if (!res.ok) {
        let ghMsg = `GitHub API returned HTTP ${res.status}`;
        try {
          const body = (await res.json()) as any;
          if (body?.message) {
            ghMsg = scrubSensitiveText(String(body.message), config.githubToken);
          }
        } catch {
          // ignore parse failure
        }
        if (res.status === 404) {
          throw new RepoProviderError(
            `Repository path or branch not found (${ghMsg}).`,
            404,
            'GITHUB_NOT_FOUND'
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new RepoProviderError(
            `GitHub access denied or rate limited (${ghMsg}).`,
            502,
            'GITHUB_AUTH_OR_RATE_LIMIT'
          );
        }
        throw new RepoProviderError(ghMsg, 502, 'GITHUB_UPSTREAM_ERROR');
      }
      return await res.json();
    } catch (err: any) {
      if (err instanceof RepoProviderError) throw err;
      if (err?.name === 'AbortError') {
        throw new RepoProviderError('GitHub API request timed out.', 504, 'GITHUB_TIMEOUT');
      }
      const clean = scrubSensitiveText(err?.message || 'Upstream network error', config.githubToken);
      throw new RepoProviderError(`Failed to reach GitHub API: ${clean}`, 502, 'GITHUB_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  async function walkLocalTree(): Promise<RepoTreeEntry[]> {
    const rootCheck = await resolveConfinedLocalPath(config.localRepoRoot, '');
    if (!rootCheck.valid) {
      throw new RepoProviderError(rootCheck.error, 503, 'LOCAL_ROOT_UNAVAILABLE');
    }

    const results: RepoTreeEntry[] = [];
    const queue: Array<{ absDir: string; relDir: string }> = [
      { absDir: rootCheck.realRoot, relDir: '' },
    ];

    while (queue.length > 0 && results.length < MAX_TREE_ENTRIES) {
      const current = queue.shift()!;
      const dirents = await fs.readdir(current.absDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirents) {
        if (results.length >= MAX_TREE_ENTRIES) break;
        const relPosix = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;
        if (isSensitiveOrIgnoredPath(relPosix)) continue;

        const absChild = path.join(current.absDir, entry.name);
        if (entry.isSymbolicLink()) {
          // Verify symlink stays inside realRoot
          let realChild: string;
          try {
            realChild = await fs.realpath(absChild);
          } catch {
            continue;
          }
          if (realChild !== rootCheck.realRoot && !realChild.startsWith(rootCheck.realRoot + path.sep)) {
            continue;
          }
          const stat = await fs.stat(realChild).catch(() => null);
          if (!stat) continue;
          if (stat.isDirectory()) {
            results.push({ path: relPosix, type: 'dir', size: 0 });
            queue.push({ absDir: realChild, relDir: relPosix });
          } else if (stat.isFile()) {
            results.push({ path: relPosix, type: 'file', size: stat.size });
          }
          continue;
        }

        if (entry.isDirectory()) {
          results.push({ path: relPosix, type: 'dir', size: 0 });
          queue.push({ absDir: absChild, relDir: relPosix });
        } else if (entry.isFile()) {
          const stat = await fs.stat(absChild).catch(() => null);
          results.push({ path: relPosix, type: 'file', size: stat?.size || 0 });
        }
      }
    }

    return results;
  }

  async function getTree(): Promise<RepoTreeEntry[]> {
    const mode = getActiveMode();
    if (cachedTree && Date.now() - cachedTree.fetchedAt < CACHE_TTL_MS) {
      return cachedTree.entries;
    }

    let entries: RepoTreeEntry[] = [];
    if (mode === 'local') {
      entries = await walkLocalTree();
    } else {
      const url = `https://api.github.com/repos/${encodeURIComponent(
        config.githubOwner
      )}/${encodeURIComponent(config.githubRepo)}/git/trees/${encodeURIComponent(
        config.githubBranch
      )}?recursive=1`;
      const data = await githubFetchJson(url);
      const rawTree = Array.isArray(data?.tree) ? data.tree : [];
      for (const item of rawTree) {
        const itemPath = typeof item?.path === 'string' ? item.path : '';
        if (!itemPath || isSensitiveOrIgnoredPath(itemPath)) continue;
        entries.push({
          path: itemPath,
          type: item.type === 'tree' ? 'dir' : 'file',
          size: typeof item?.size === 'number' ? item.size : 0,
        });
        if (entries.length >= MAX_TREE_ENTRIES) break;
      }
    }

    cachedTree = { fetchedAt: Date.now(), entries };
    return entries;
  }

  async function readRawTextFile(relPosix: string): Promise<{ content: string; sizeBytes: number }> {
    const cached = cachedFiles.get(relPosix);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { content: cached.content, sizeBytes: cached.sizeBytes };
    }

    const mode = getActiveMode();
    let content = '';
    let sizeBytes = 0;

    if (mode === 'local') {
      const confined = await resolveConfinedLocalPath(config.localRepoRoot, relPosix);
      if (!confined.valid) {
        throw new RepoProviderError(confined.error, 404, 'FILE_NOT_FOUND');
      }
      const stat = await fs.stat(confined.fullPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new RepoProviderError(`"${relPosix}" is not a readable file.`, 400, 'NOT_A_FILE');
      }
      if (stat.size > MAX_FILE_BYTES) {
        throw new RepoProviderError(
          `File "${relPosix}" (${stat.size} bytes) exceeds max allowed size (${MAX_FILE_BYTES} bytes).`,
          413,
          'FILE_TOO_LARGE'
        );
      }
      const buf = await fs.readFile(confined.fullPath);
      if (isLikelyBinary(relPosix, buf)) {
        throw new RepoProviderError(`Binary file "${relPosix}" cannot be read as source text.`, 415, 'BINARY_FILE');
      }
      content = buf.toString('utf8');
      sizeBytes = buf.byteLength;
    } else {
      const url = `https://api.github.com/repos/${encodeURIComponent(
        config.githubOwner
      )}/${encodeURIComponent(config.githubRepo)}/contents/${encodeGithubPath(
        relPosix
      )}?ref=${encodeURIComponent(config.githubBranch)}`;
      const data = await githubFetchJson(url);
      if (Array.isArray(data) || data?.type !== 'file') {
        throw new RepoProviderError(`"${relPosix}" is a directory, not a file.`, 400, 'NOT_A_FILE');
      }
      const declaredSize = typeof data?.size === 'number' ? data.size : 0;
      if (declaredSize > MAX_FILE_BYTES) {
        throw new RepoProviderError(
          `File "${relPosix}" (${declaredSize} bytes) exceeds max allowed size (${MAX_FILE_BYTES} bytes).`,
          413,
          'FILE_TOO_LARGE'
        );
      }
      if (data?.encoding === 'base64' && typeof data?.content === 'string') {
        const buf = Buffer.from(data.content.replace(/\n/g, ''), 'base64');
        if (isLikelyBinary(relPosix, buf)) {
          throw new RepoProviderError(`Binary file "${relPosix}" cannot be read as source text.`, 415, 'BINARY_FILE');
        }
        content = buf.toString('utf8');
        sizeBytes = buf.byteLength;
      } else if (typeof data?.content === 'string') {
        if (isLikelyBinary(relPosix, data.content)) {
          throw new RepoProviderError(`Binary file "${relPosix}" cannot be read as source text.`, 415, 'BINARY_FILE');
        }
        content = data.content;
        sizeBytes = Buffer.byteLength(content, 'utf8');
      } else {
        throw new RepoProviderError(`Unable to decode contents for "${relPosix}".`, 502, 'UNREADABLE_FILE');
      }
    }

    if (cachedFiles.size > 120) {
      const oldestKey = cachedFiles.keys().next().value;
      if (oldestKey) cachedFiles.delete(oldestKey);
    }
    cachedFiles.set(relPosix, { fetchedAt: Date.now(), content, sizeBytes });

    return { content, sizeBytes };
  }

  return {
    async getInfo(): Promise<RepoInfoResult> {
      const repository =
        config.resolvedMode === 'github'
          ? `${config.githubOwner}/${config.githubRepo}`
          : config.resolvedMode === 'local'
          ? 'local-workspace'
          : null;

      if (config.resolvedMode === 'unconfigured') {
        return {
          configured: false,
          mode: 'unconfigured',
          repository: null,
          branch: config.githubBranch,
          readOnly: true,
          capabilities: ['list_source_files', 'read_source_file', 'search_code'],
          topDirectories: [],
        };
      }

      const entries = await getTree();
      const topDirectories = entries
        .filter((e) => e.type === 'dir' && !e.path.includes('/'))
        .map((e) => e.path)
        .sort((a, b) => a.localeCompare(b));
      const totalFiles = entries.filter((e) => e.type === 'file').length;

      return {
        configured: true,
        mode: config.resolvedMode,
        repository,
        branch: config.githubBranch,
        readOnly: true,
        capabilities: ['list_source_files', 'read_source_file', 'search_code'],
        topDirectories,
        totalFiles,
      };
    },

    async listSourceFiles(options: ListSourceFilesOptions = {}): Promise<ListSourceFilesResult> {
      const mode = getActiveMode();
      const pathCheck = validateRepoPath(options.path, { allowEmpty: true });
      if (!pathCheck.valid) {
        throw new RepoProviderError(pathCheck.error, 400, 'INVALID_PATH');
      }

      const basePrefix = pathCheck.normalized;
      const depth = clampInt(options.depth, 2, 1, 6);
      const limit = clampInt(options.limit, 150, 1, 400);
      const extFilter = normalizeExtensionFilter(options.extension);

      const tree = await getTree();
      if (basePrefix) {
        const exists = tree.some((e) => e.path === basePrefix || e.path.startsWith(`${basePrefix}/`));
        if (!exists) {
          throw new RepoProviderError(`Directory "${basePrefix}" not found in repository.`, 404, 'PATH_NOT_FOUND');
        }
      }

      const matchedDirs: string[] = [];
      const matchedFiles: Array<{ path: string; size: number; extension: string }> = [];
      const extensionBreakdown: Record<string, number> = {};

      for (const entry of tree) {
        if (basePrefix) {
          if (!entry.path.startsWith(`${basePrefix}/`)) continue;
        }
        const relToBase = basePrefix ? entry.path.slice(basePrefix.length + 1) : entry.path;
        if (!relToBase) continue;
        const segmentDepth = relToBase.split('/').length;
        if (segmentDepth > depth) continue;

        if (entry.type === 'dir') {
          if (!extFilter) {
            matchedDirs.push(entry.path);
          }
        } else {
          const ext = path.posix.extname(entry.path).toLowerCase() || '(none)';
          if (extFilter && ext !== extFilter) continue;
          extensionBreakdown[ext] = (extensionBreakdown[ext] || 0) + 1;
          matchedFiles.push({
            path: entry.path,
            size: entry.size,
            extension: ext,
          });
        }
      }

      const totalMatched = matchedDirs.length + matchedFiles.length;
      const directories = matchedDirs.slice(0, limit);
      const remainingSlots = Math.max(0, limit - directories.length);
      const files = matchedFiles.slice(0, remainingSlots);
      const returnedCount = directories.length + files.length;

      return {
        basePath: basePrefix || '.',
        branch: config.githubBranch,
        mode,
        totalMatched,
        returnedCount,
        truncated: totalMatched > returnedCount,
        directories,
        files,
        extensionBreakdown,
      };
    },

    async readSourceFile(options: ReadSourceFileOptions): Promise<ReadSourceFileResult> {
      getActiveMode();
      const pathCheck = validateRepoPath(options?.path, { allowEmpty: false });
      if (!pathCheck.valid) {
        throw new RepoProviderError(pathCheck.error, 400, 'INVALID_PATH');
      }

      const filePath = pathCheck.normalized;
      const { content, sizeBytes } = await readRawTextFile(filePath);
      const allLines = content.split(/\r?\n/);
      const totalLines = allLines.length;

      const startLine = clampInt(options.startLine, 1, 1, Math.max(1, totalLines));
      const requestedEnd =
        options.endLine !== undefined
          ? clampInt(options.endLine, startLine + 199, startLine, totalLines)
          : Math.min(totalLines, startLine + 199);
      const cappedEnd = Math.min(totalLines, requestedEnd, startLine + 399);

      const slice = allLines.slice(startLine - 1, cappedEnd);
      const lines = slice.map((lineText, idx) => ({
        lineNumber: startLine + idx,
        content: lineText,
      }));

      const formatted = lines.map((l) => `${l.lineNumber}: ${l.content}`).join('\n');

      return {
        path: filePath,
        branch: config.githubBranch,
        extension: path.posix.extname(filePath).toLowerCase() || '(none)',
        startLine,
        endLine: cappedEnd,
        totalLines,
        sizeBytes,
        truncated: cappedEnd < totalLines || startLine > 1,
        lines,
        content: formatted,
      };
    },

    async searchCode(options: SearchCodeOptions): Promise<SearchCodeResult> {
      getActiveMode();
      const rawQuery = typeof options?.query === 'string' ? options.query.trim() : '';
      if (!rawQuery) {
        throw new RepoProviderError('Search query is required.', 400, 'INVALID_QUERY');
      }
      if (rawQuery.length > 160) {
        throw new RepoProviderError('Search query must be 160 characters or fewer.', 400, 'QUERY_TOO_LONG');
      }

      const pathCheck = validateRepoPath(options.path, { allowEmpty: true });
      if (!pathCheck.valid) {
        throw new RepoProviderError(pathCheck.error, 400, 'INVALID_PATH');
      }
      const scopePrefix = pathCheck.normalized;
      const extFilter = normalizeExtensionFilter(options.extension);
      const caseSensitive = Boolean(options.caseSensitive);
      const limit = clampInt(options.limit, 30, 1, 80);

      const tree = await getTree();
      const candidateFiles = tree.filter((entry) => {
        if (entry.type !== 'file') return false;
        if (scopePrefix && entry.path !== scopePrefix && !entry.path.startsWith(`${scopePrefix}/`)) {
          return false;
        }
        const ext = path.posix.extname(entry.path).toLowerCase();
        if (ext && BINARY_EXTENSIONS.has(ext)) return false;
        if (extFilter && ext !== extFilter) return false;
        if (entry.size > MAX_SEARCH_FILE_BYTES) return false;
        return true;
      });

      const filesToScan = candidateFiles.slice(0, MAX_SEARCH_FILES);
      const needle = caseSensitive ? rawQuery : rawQuery.toLowerCase();
      const matches: CodeSearchMatch[] = [];
      let filesScanned = 0;
      let truncated = candidateFiles.length > filesToScan.length;

      const CONCURRENCY = 6;
      for (let i = 0; i < filesToScan.length && matches.length < limit; i += CONCURRENCY) {
        const batch = filesToScan.slice(i, i + CONCURRENCY);
        const contents = await Promise.all(
          batch.map(async (f) => {
            try {
              const res = await readRawTextFile(f.path);
              return { file: f.path, text: res.content };
            } catch {
              return null;
            }
          })
        );

        for (const item of contents) {
          if (!item) continue;
          filesScanned++;
          const lines = item.text.split(/\r?\n/);
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            const rawLine = lines[lineIdx];
            const haystack = caseSensitive ? rawLine : rawLine.toLowerCase();
            if (haystack.includes(needle)) {
              matches.push({
                file: item.file,
                lineNumber: lineIdx + 1,
                line: rawLine.slice(0, 300),
                matchType: classifyCodeMatch(rawLine),
                contextBefore: lineIdx > 0 ? lines[lineIdx - 1].slice(0, 200) : undefined,
                contextAfter: lineIdx + 1 < lines.length ? lines[lineIdx + 1].slice(0, 200) : undefined,
              });
              if (matches.length >= limit) {
                truncated = true;
                break;
              }
            }
          }
          if (matches.length >= limit) break;
        }
      }

      return {
        query: rawQuery,
        branch: config.githubBranch,
        scopePath: scopePrefix || '.',
        totalMatches: matches.length,
        filesScanned,
        truncated,
        matches,
      };
    },
  };
}
