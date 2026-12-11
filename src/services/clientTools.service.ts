import { LocalConfigManager } from '../../shared/config/local-config';
import { getModelSelection } from '../../shared/config/model-selection';
import { WebSearchResultItem } from '../../shared/types/chat';
import { validateModelForRole } from '../../shared/types/provider';
import { localChatDb } from './localChatDb';
import { LocalErrorLog } from './localErrorLog';
import { LocalUsageTracker } from './localUsageTracker';
import { SourceBackendService, normalizeSourceServerUrl } from './sourceBackend.service';
import { getVariablesStorageMode, initVariablesStorage } from './variablesStorage';

export interface ClientToolStatusItem {
  name: string;
  displayName: string;
  description: string;
  category: string;
  permissionLevel: 'read_only' | 'sensitive';
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  callsToday: number;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  successRate: number | null;
  avgDurationMs: number;
  lastUsedAt: string | null;
  lastError?: string | null;
}

export interface ClientToolTestResult {
  success: boolean;
  toolName: string;
  durationMs: number;
  message: string;
  error?: string;
  preview?: string;
}

export interface ClientToolExecutionResult<T = any> {
  success: boolean;
  toolName: string;
  data?: T;
  error?: string;
  executionTimeMs: number;
  sources?: WebSearchResultItem[];
}

interface StoredToolStats {
  callsToday: number;
  todayDate: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  totalDurationMs: number;
  lastUsedAt: string | null;
  lastError?: string | null;
}

const TOOL_TOGGLES_DB_KEY = 'jexa_client_tool_toggles_v1';
const TOOL_STATS_DB_KEY = 'jexa_client_tool_stats_v1';

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_EXTRACT_ENDPOINT = 'https://api.tavily.com/extract';

const togglesMap = new Map<string, boolean>();
const statsMap = new Map<string, StoredToolStats>();
let hydrated = false;

function getTodayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

async function ensureHydrated(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const savedToggles = await localChatDb.getSetting<Record<string, boolean>>(TOOL_TOGGLES_DB_KEY);
    if (savedToggles && typeof savedToggles === 'object') {
      for (const [k, v] of Object.entries(savedToggles)) {
        if (typeof v === 'boolean') togglesMap.set(k, v);
      }
    }
    const savedStats = await localChatDb.getSetting<Record<string, StoredToolStats>>(TOOL_STATS_DB_KEY);
    if (savedStats && typeof savedStats === 'object') {
      for (const [k, v] of Object.entries(savedStats)) {
        if (v && typeof v === 'object') statsMap.set(k, v);
      }
    }
  } catch {
    // Ignore IndexedDB hydration errors
  }
}

async function persistToggles(): Promise<void> {
  const obj: Record<string, boolean> = {};
  togglesMap.forEach((v, k) => {
    obj[k] = v;
  });
  await localChatDb.setSetting(TOOL_TOGGLES_DB_KEY, obj).catch(() => {});
}

async function persistStats(): Promise<void> {
  const obj: Record<string, StoredToolStats> = {};
  statsMap.forEach((v, k) => {
    obj[k] = v;
  });
  await localChatDb.setSetting(TOOL_STATS_DB_KEY, obj).catch(() => {});
}

function recordToolStat(toolName: string, success: boolean, durationMs: number, error?: string): void {
  const today = getTodayUtcDate();
  const prev = statsMap.get(toolName);
  const callsToday = prev && prev.todayDate === today ? prev.callsToday + 1 : 1;
  const totalCalls = (prev?.totalCalls || 0) + 1;
  const successCount = (prev?.successCount || 0) + (success ? 1 : 0);
  const failureCount = (prev?.failureCount || 0) + (success ? 0 : 1);
  const totalDurationMs = (prev?.totalDurationMs || 0) + Math.max(0, Math.round(durationMs));

  statsMap.set(toolName, {
    callsToday,
    todayDate: today,
    totalCalls,
    successCount,
    failureCount,
    totalDurationMs,
    lastUsedAt: new Date().toISOString(),
    lastError: success ? null : error || 'Execution failed',
  });
  void persistStats();
}

export function isAuthoritativeDomain(domain?: string): boolean {
  if (!domain) return false;
  const lower = domain.toLowerCase();
  if (lower.endsWith('.gov') || lower.includes('.gov.') || lower.endsWith('.edu') || lower.includes('.edu.')) {
    return true;
  }
  const authoritativeList = [
    'reuters.com',
    'apnews.com',
    'bbc.com',
    'bbc.co.uk',
    'bloomberg.com',
    'who.int',
    'un.org',
    'worldbank.org',
    'imf.org',
    'developer.mozilla.org',
    'nodejs.org',
    'github.com',
    'w3.org',
    'ietf.org',
    'react.dev',
    'typescriptlang.org',
    'python.org',
    'docs.python.org',
    'npmjs.com',
    'vite.dev',
    'vitejs.dev',
    'capacitorjs.com',
    'tailwindcss.com',
    'ai.google.dev',
  ];
  return authoritativeList.some((auth) => lower === auth || lower.endsWith('.' + auth));
}

export function validateExternalUrl(rawUrl: string): {
  valid: boolean;
  error?: string;
  url?: string;
  domain?: string;
} {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'URL must be a non-empty string.' };
  }
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return { valid: false, error: 'Only HTTP and HTTPS URLs are permitted.' };
  }
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    const isBlocked =
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      /^10\./.test(hostname) ||
      /^192\.168\./.test(hostname) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
      /^169\.254\./.test(hostname);

    if (isBlocked) {
      return { valid: false, error: 'Access to local/private network addresses is blocked.' };
    }
    return { valid: true, url: parsed.toString(), domain: hostname.replace(/^www\./, '') };
  } catch {
    return { valid: false, error: 'Invalid URL format.' };
  }
}

export async function runTavilySearchDirect(
  query: string,
  options: { maxResults?: number; searchDepth?: 'basic' | 'advanced' } = {}
): Promise<{
  success: boolean;
  query: string;
  results: WebSearchResultItem[];
  error?: string;
  code?: 'MISSING_TAVILY_KEY' | 'API_ERROR' | 'NETWORK_ERROR' | 'TIMEOUT';
}> {
  await initVariablesStorage();
  const trimmedQuery = (query || '').trim();
  if (!trimmedQuery) {
    return { success: false, query: '', results: [], error: 'Search query cannot be empty.' };
  }

  const apiKey = (LocalConfigManager.get('TAVILY_API_KEY') || '').trim();
  if (!apiKey) {
    return {
      success: false,
      query: trimmedQuery,
      results: [],
      code: 'MISSING_TAVILY_KEY',
      error: 'TAVILY_API_KEY is not configured. Add it in Variables to use live web search.',
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(TAVILY_SEARCH_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        api_key: apiKey,
        query: trimmedQuery,
        search_depth: options.searchDepth || 'basic',
        include_answer: false,
        include_images: false,
        max_results: Math.min(options.maxResults || 5, 8),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      let errMsg = `Tavily returned HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        errMsg = errJson?.detail?.error || errJson?.detail || errJson?.error || errMsg;
      } catch {
        // ignore parse errors
      }
      LocalUsageTracker.recordAICall({
        provider: 'tavily',
        model: 'tavily-search',
        purpose: 'tavily_search',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        usageStatus: 'UNKNOWN',
        durationMs: Date.now() - startedAt,
        status: res.status === 429 ? 'rate_limited' : 'error',
        errorStatusCode: res.status,
        errorMessage: errMsg,
      });
      LocalErrorLog.record({
        source: 'web_search',
        code: 'TAVILY_API_ERROR',
        statusCode: res.status,
        message: errMsg,
      });
      return {
        success: false,
        query: trimmedQuery,
        results: [],
        code: 'API_ERROR',
        error: errMsg,
      };
    }

    const data = await res.json();
    const rawResults = Array.isArray(data?.results) ? data.results : [];
    const seenUrls = new Set<string>();
    const results: WebSearchResultItem[] = [];

    for (const item of rawResults) {
      const rawUrl = (item?.url || '').trim();
      if (!rawUrl) continue;
      let domain = '';
      let normUrl = rawUrl;
      try {
        const parsed = new URL(rawUrl);
        domain = parsed.hostname.replace(/^www\./, '');
        parsed.hash = '';
        normUrl = parsed.toString().replace(/\/+$/, '');
      } catch {
        // ignore
      }
      if (seenUrls.has(normUrl)) continue;
      seenUrls.add(normUrl);

      const content = (item?.content || item?.snippet || item?.raw_content || '').trim();
      const title = (item?.title || domain || 'Web Result').trim();
      results.push({
        title,
        url: rawUrl,
        content,
        score: typeof item?.score === 'number' ? item.score : undefined,
        publishedDate: item?.published_date || item?.publishedDate,
        domain: domain || undefined,
        faviconUrl: domain
          ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`
          : undefined,
        isAccessible: content.length > 20,
        authoritative: isAuthoritativeDomain(domain),
      });
    }

    results.sort((a, b) => {
      if (Boolean(b.authoritative) !== Boolean(a.authoritative)) {
        return b.authoritative ? 1 : -1;
      }
      return (b.score || 0) - (a.score || 0);
    });

    LocalUsageTracker.recordAICall({
      provider: 'tavily',
      model: 'tavily-search',
      purpose: 'tavily_search',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      usageStatus: 'UNKNOWN',
      durationMs: Date.now() - startedAt,
      status: 'ok',
    });

    return {
      success: true,
      query: trimmedQuery,
      results,
    };
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    const message = isTimeout
      ? 'Tavily search timed out after 12 seconds.'
      : `Unable to reach Tavily directly from browser: ${err?.message || 'Network/CORS error'}`;
    LocalUsageTracker.recordAICall({
      provider: 'tavily',
      model: 'tavily-search',
      purpose: 'tavily_search',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      usageStatus: 'UNKNOWN',
      durationMs: Date.now() - startedAt,
      status: 'error',
      errorCode: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: message,
    });
    LocalErrorLog.record({
      source: 'web_search',
      code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      message,
    });
    return {
      success: false,
      query: trimmedQuery,
      results: [],
      code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runTavilyExtractDirect(url: string): Promise<{
  success: boolean;
  url: string;
  domain?: string;
  title?: string;
  text: string;
  error?: string;
}> {
  await initVariablesStorage();
  const check = validateExternalUrl(url);
  if (!check.valid || !check.url) {
    return { success: false, url, text: '', error: check.error || 'Invalid URL' };
  }

  const apiKey = (LocalConfigManager.get('TAVILY_API_KEY') || '').trim();
  if (!apiKey) {
    return {
      success: false,
      url: check.url,
      domain: check.domain,
      text: '',
      error: 'Opening arbitrary pages in a browser requires TAVILY_API_KEY in Variables (direct HTML scraping is blocked by browser CORS).',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(TAVILY_EXTRACT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, urls: [check.url] }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        success: false,
        url: check.url,
        domain: check.domain,
        text: '',
        error: `Tavily extract returned HTTP ${res.status}`,
      };
    }

    const data = await res.json();
    const item = Array.isArray(data?.results) ? data.results[0] : null;
    const rawContent = (item?.raw_content || item?.content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 4000);

    if (!rawContent) {
      const failErr = data?.failed_results?.[0]?.error || 'No readable content returned for URL.';
      return {
        success: false,
        url: check.url,
        domain: check.domain,
        text: '',
        error: failErr,
      };
    }

    return {
      success: true,
      url: check.url,
      domain: check.domain,
      title: item?.title || check.domain,
      text: rawContent,
    };
  } catch (err: any) {
    const message =
      err?.name === 'AbortError'
        ? 'Link extraction timed out.'
        : `Link extraction error: ${err?.message || 'Network/CORS failure'}`;
    LocalErrorLog.record({ source: 'open_link', message });
    return {
      success: false,
      url: check.url,
      domain: check.domain,
      text: '',
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getSourceBackendAvailability(
  forceCheck = false
): Promise<{ available: boolean; reason?: string }> {
  const rawUrl = (LocalConfigManager.get('JEXA_SOURCE_SERVER_URL') || '').trim();
  if (!rawUrl) {
    return {
      available: false,
      reason: 'Configure Jexa Source Server URL in Variables to enable source-code tools.',
    };
  }
  const norm = normalizeSourceServerUrl(rawUrl);
  if (!norm.valid) {
    return { available: false, reason: norm.error };
  }
  const health = await SourceBackendService.checkHealth(forceCheck);
  if (health.state === 'connected') {
    return { available: true };
  }
  return {
    available: false,
    reason:
      health.lastError ||
      'Jexa Source Server is offline or unreachable. Core AI chat and web search continue normally.',
  };
}

interface InternalToolSpec {
  name: string;
  displayName: string;
  description: string;
  category: string;
  permissionLevel: 'read_only' | 'sensitive';
  defaultEnabled: boolean;
  isAvailable: () => Promise<{ available: boolean; reason?: string }> | { available: boolean; reason?: string };
  parameters: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
  execute: (args: Record<string, any>, messageId?: string) => Promise<ClientToolExecutionResult>;
}

const TOOL_SPECS: InternalToolSpec[] = [
  {
    name: 'web_search',
    displayName: 'Web Search',
    description:
      'Search the live web directly via Tavily for current events, recent facts, releases, documentation, and sources.',
    category: 'web',
    permissionLevel: 'read_only',
    defaultEnabled: true,
    isAvailable: () => {
      const hasKey = Boolean((LocalConfigManager.get('TAVILY_API_KEY') || '').trim());
      return hasKey
        ? { available: true }
        : { available: false, reason: 'Add TAVILY_API_KEY in Variables to enable live web search.' };
    },
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Concise web search query.' },
        maxResults: { type: 'number', description: 'Number of search results (1-6).' },
      },
      required: ['query'],
    },
    execute: async (args) => {
      const started = Date.now();
      const query = String(args?.query || '').trim();
      const res = await runTavilySearchDirect(query, {
        maxResults: typeof args?.maxResults === 'number' ? args.maxResults : 5,
      });
      return {
        success: res.success,
        toolName: 'web_search',
        data: {
          query: res.query,
          results: res.results.map((r) => ({
            title: r.title,
            url: r.url,
            snippet: r.content,
            domain: r.domain,
            publishedDate: r.publishedDate,
          })),
        },
        sources: res.results,
        error: res.error,
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'open_link',
    displayName: 'Open & Analyze Link',
    description:
      'Extract readable text and metadata from a specific public URL using Tavily Extract.',
    category: 'web',
    permissionLevel: 'read_only',
    defaultEnabled: true,
    isAvailable: () => {
      const hasKey = Boolean((LocalConfigManager.get('TAVILY_API_KEY') || '').trim());
      return hasKey
        ? { available: true }
        : { available: false, reason: 'Requires TAVILY_API_KEY in Variables for browser URL extraction.' };
    },
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The full http/https URL to inspect.' },
      },
      required: ['url'],
    },
    execute: async (args) => {
      const started = Date.now();
      const url = String(args?.url || '').trim();
      const res = await runTavilyExtractDirect(url);
      return {
        success: res.success,
        toolName: 'open_link',
        data: {
          url: res.url,
          title: res.title,
          domain: res.domain,
          text: res.text,
        },
        error: res.error,
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'system_time',
    displayName: 'System Time',
    description: 'Return current UTC date/time and local formatted time in any IANA timezone.',
    category: 'system',
    permissionLevel: 'read_only',
    defaultEnabled: true,
    isAvailable: () => ({ available: true }),
    parameters: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: 'Optional IANA timezone name (e.g. Africa/Freetown, UTC).' },
      },
    },
    execute: async (args) => {
      const started = Date.now();
      const now = new Date();
      const tz =
        (typeof args?.timezone === 'string' && args.timezone.trim()) ||
        Intl.DateTimeFormat().resolvedOptions().timeZone ||
        'UTC';
      let localFormatted = now.toISOString();
      try {
        localFormatted = new Intl.DateTimeFormat('en-US', {
          dateStyle: 'full',
          timeStyle: 'long',
          timeZone: tz,
        }).format(now);
      } catch {
        localFormatted = now.toUTCString();
      }
      return {
        success: true,
        toolName: 'system_time',
        data: {
          isoUtc: now.toISOString(),
          timezone: tz,
          formattedLocal: localFormatted,
          timestampMs: now.getTime(),
        },
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'system_check',
    displayName: 'Device & AI Health Check',
    description:
      'Inspect local device IndexedDB readiness, configured API keys, selected Gemini models, and network status.',
    category: 'system',
    permissionLevel: 'sensitive',
    defaultEnabled: true,
    isAvailable: () => ({ available: true }),
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: async () => {
      const started = Date.now();
      await initVariablesStorage();
      const cfg = LocalConfigManager.getGeminiConfig();
      const sel = getModelSelection();
      const hasGeminiKey = Boolean(cfg.apiKey);
      const hasTavilyKey = Boolean((LocalConfigManager.get('TAVILY_API_KEY') || '').trim());
      const chatCheck = validateModelForRole(sel.primaryChatModel, 'chat');
      const dbReady = await localChatDb.ensureReady();
      const audioStats = await localChatDb.getAudioCacheStats();
      const sourceStatus = await SourceBackendService.checkHealth(false);

      const recommendations: string[] = [];
      if (!hasGeminiKey) recommendations.push('Add GEMINI_API_KEY in Variables');
      if (!chatCheck.valid) recommendations.push('Choose a primary Gemini chat model in Settings');
      if (!hasTavilyKey) recommendations.push('Add TAVILY_API_KEY in Variables for live web search');
      if (!sourceStatus.configured) {
        recommendations.push('Optional: Set Jexa Source Server URL in Variables to enable code intelligence tools');
      } else if (sourceStatus.state !== 'connected') {
        recommendations.push(`Jexa Source Server (${sourceStatus.state}): ${sourceStatus.lastError || 'unreachable'}`);
      }

      return {
        success: true,
        toolName: 'system_check',
        data: {
          overallStatus: hasGeminiKey && chatCheck.valid ? 'OK' : 'NEEDS_SETUP',
          mode: 'Hybrid Frontend-First (Direct AI + IndexedDB + Optional Jexa Source Server)',
          networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
          storageMode: getVariablesStorageMode(),
          indexedDbReady: dbReady,
          audioCache: audioStats,
          aiProviders: {
            geminiKeyConfigured: hasGeminiKey,
            primaryChatModel: sel.primaryChatModel || '(not selected)',
            backupEnabled: sel.backupEnabled,
            backupChatModel: sel.backupChatModel || '(none)',
            voiceTtsModel: sel.voiceTtsModel || '(not selected)',
            liveVoiceModel: sel.liveVoiceModel || '(not selected)',
          },
          search: {
            tavilyConfigured: hasTavilyKey,
          },
          sourceBackend: {
            configured: sourceStatus.configured,
            state: sourceStatus.state,
            mode: sourceStatus.mode || 'unconfigured',
            repository: sourceStatus.repository || null,
            branch: sourceStatus.branch || null,
            lastError: sourceStatus.lastError || null,
          },
          recommendations,
        },
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'recent_errors',
    displayName: 'Recent Client Errors',
    description: 'Retrieve scrubbed recent provider, search, and runtime errors buffered in IndexedDB.',
    category: 'diagnostics',
    permissionLevel: 'sensitive',
    defaultEnabled: true,
    isAvailable: () => ({ available: true }),
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of recent errors to return (1-50).' },
      },
    },
    execute: async (args) => {
      const started = Date.now();
      const limit = typeof args?.limit === 'number' ? Math.min(Math.max(1, args.limit), 50) : 15;
      const errors = LocalErrorLog.listRecent(limit);
      return {
        success: true,
        toolName: 'recent_errors',
        data: {
          count: errors.length,
          errors,
        },
        executionTimeMs: Date.now() - started,
      };
    },
  },
  // Read-only repository source-code intelligence tools backed by independent Jexa Source Server
  {
    name: 'list_source_files',
    displayName: 'List Source Files',
    description:
      'Browse repository directories, files, and extension structure via the connected read-only Jexa Source Server.',
    category: 'code',
    permissionLevel: 'sensitive',
    defaultEnabled: true,
    isAvailable: () => getSourceBackendAvailability(false),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional relative repository directory path (omit or empty for root).',
        },
        depth: {
          type: 'number',
          description: 'Directory recursion depth (1-6, default 2).',
        },
        extension: {
          type: 'string',
          description: 'Optional file extension filter such as .ts or .tsx.',
        },
        limit: {
          type: 'number',
          description: 'Maximum entries to return (1-400).',
        },
      },
    },
    execute: async (args) => {
      const started = Date.now();
      const res = await SourceBackendService.listSourceFiles({
        path: typeof args?.path === 'string' ? args.path : undefined,
        depth: typeof args?.depth === 'number' ? args.depth : undefined,
        extension: typeof args?.extension === 'string' ? args.extension : undefined,
        limit: typeof args?.limit === 'number' ? args.limit : undefined,
      });
      return {
        success: res.ok,
        toolName: 'list_source_files',
        data: res.data,
        error: res.error,
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'read_source_file',
    displayName: 'Read Source File',
    description:
      'Read line ranges from a repository source file via the connected read-only Jexa Source Server.',
    category: 'code',
    permissionLevel: 'sensitive',
    defaultEnabled: true,
    isAvailable: () => getSourceBackendAvailability(false),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path to the source file inside the repository.',
        },
        startLine: {
          type: 'number',
          description: '1-based starting line number (default 1).',
        },
        endLine: {
          type: 'number',
          description: '1-based ending line number (max 400 lines per read).',
        },
      },
      required: ['path'],
    },
    execute: async (args) => {
      const started = Date.now();
      const filePath = typeof args?.path === 'string' ? args.path.trim() : '';
      if (!filePath) {
        return {
          success: false,
          toolName: 'read_source_file',
          error: 'File path is required.',
          executionTimeMs: Date.now() - started,
        };
      }
      const res = await SourceBackendService.readSourceFile({
        path: filePath,
        startLine: typeof args?.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args?.endLine === 'number' ? args.endLine : undefined,
      });
      return {
        success: res.ok,
        toolName: 'read_source_file',
        data: res.data,
        error: res.error,
        executionTimeMs: Date.now() - started,
      };
    },
  },
  {
    name: 'search_code',
    displayName: 'Search Code',
    description:
      'Search across repository source files for symbols, functions, errors, or definitions via Jexa Source Server.',
    category: 'code',
    permissionLevel: 'sensitive',
    defaultEnabled: true,
    isAvailable: () => getSourceBackendAvailability(false),
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Text or symbol name to search for across source files.',
        },
        path: {
          type: 'string',
          description: 'Optional relative directory prefix to narrow the search.',
        },
        extension: {
          type: 'string',
          description: 'Optional file extension filter (e.g. .ts).',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Whether to perform a case-sensitive match (default false).',
        },
        limit: {
          type: 'number',
          description: 'Maximum matches to return (1-80).',
        },
      },
      required: ['query'],
    },
    execute: async (args) => {
      const started = Date.now();
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return {
          success: false,
          toolName: 'search_code',
          error: 'Search query is required.',
          executionTimeMs: Date.now() - started,
        };
      }
      const res = await SourceBackendService.searchCode({
        query,
        path: typeof args?.path === 'string' ? args.path : undefined,
        extension: typeof args?.extension === 'string' ? args.extension : undefined,
        caseSensitive: typeof args?.caseSensitive === 'boolean' ? args.caseSensitive : undefined,
        limit: typeof args?.limit === 'number' ? args.limit : undefined,
      });
      return {
        success: res.ok,
        toolName: 'search_code',
        data: res.data,
        error: res.error,
        executionTimeMs: Date.now() - started,
      };
    },
  },
];

export const ClientToolsService = {
  async getToolsStatus(): Promise<{ tools: ClientToolStatusItem[] }> {
    await initVariablesStorage();
    await ensureHydrated();
    const today = getTodayUtcDate();

    const tools: ClientToolStatusItem[] = await Promise.all(
      TOOL_SPECS.map(async (spec) => {
        const avail = await spec.isAvailable();
        const enabled = togglesMap.has(spec.name)
          ? Boolean(togglesMap.get(spec.name))
          : spec.defaultEnabled;
        const st = statsMap.get(spec.name);
        const totalCalls = st?.totalCalls || 0;
        const successCount = st?.successCount || 0;
        const failureCount = st?.failureCount || 0;
        const callsToday = st && st.todayDate === today ? st.callsToday : 0;

        return {
          name: spec.name,
          displayName: spec.displayName,
          description: spec.description,
          category: spec.category,
          permissionLevel: spec.permissionLevel,
          enabled: avail.available ? enabled : false,
          available: avail.available,
          unavailableReason: avail.reason,
          callsToday,
          totalCalls,
          successCount,
          failureCount,
          successRate: totalCalls > 0 ? Math.round((successCount / totalCalls) * 100) : null,
          avgDurationMs: totalCalls > 0 ? Math.round((st?.totalDurationMs || 0) / totalCalls) : 0,
          lastUsedAt: st?.lastUsedAt || null,
          lastError: st?.lastError || null,
        };
      })
    );

    return { tools };
  },

  async toggleTool(toolName: string, enabled?: boolean): Promise<{ success: boolean; toolName: string; enabled: boolean }> {
    await initVariablesStorage();
    await ensureHydrated();
    const spec = TOOL_SPECS.find((t) => t.name === toolName);
    if (!spec) {
      throw new Error(`Unknown tool: ${toolName}`);
    }
    const avail = await spec.isAvailable();
    if (!avail.available) {
      return { success: false, toolName, enabled: false };
    }
    const current = togglesMap.has(toolName) ? Boolean(togglesMap.get(toolName)) : spec.defaultEnabled;
    const next = typeof enabled === 'boolean' ? enabled : !current;
    togglesMap.set(toolName, next);
    await persistToggles();
    return { success: true, toolName, enabled: next };
  },

  async testTool(toolName: string): Promise<ClientToolTestResult> {
    await initVariablesStorage();
    await ensureHydrated();
    const spec = TOOL_SPECS.find((t) => t.name === toolName);
    if (!spec) {
      return {
        success: false,
        toolName,
        durationMs: 0,
        message: `Unknown tool: ${toolName}`,
        error: `Unknown tool: ${toolName}`,
      };
    }

    const isSourceTool =
      toolName === 'list_source_files' ||
      toolName === 'read_source_file' ||
      toolName === 'search_code';

    const avail = isSourceTool
      ? await getSourceBackendAvailability(true)
      : await spec.isAvailable();

    if (!avail.available) {
      return {
        success: false,
        toolName,
        durationMs: 0,
        message: avail.reason || 'Tool is currently unavailable.',
        error: avail.reason,
      };
    }

    let testArgs: Record<string, any> = {};
    if (toolName === 'web_search') {
      testArgs = { query: 'OpenAI OR Google Gemini API status', maxResults: 2 };
    } else if (toolName === 'open_link') {
      testArgs = { url: 'https://example.com' };
    } else if (toolName === 'recent_errors') {
      testArgs = { limit: 5 };
    } else if (toolName === 'list_source_files') {
      testArgs = { depth: 1, limit: 15 };
    } else if (toolName === 'read_source_file') {
      const treeProbe = await SourceBackendService.listSourceFiles({ depth: 2, limit: 10 });
      const firstFile = treeProbe.ok && Array.isArray(treeProbe.data?.files)
        ? treeProbe.data.files[0]?.path
        : undefined;
      testArgs = { path: firstFile || 'package.json', startLine: 1, endLine: 25 };
    } else if (toolName === 'search_code') {
      testArgs = { query: 'export', limit: 5 };
    }

    const res = await this.executeTool(toolName, testArgs);
    return {
      success: res.success,
      toolName,
      durationMs: res.executionTimeMs,
      message: res.success
        ? `${spec.displayName} passed in ${res.executionTimeMs}ms.`
        : res.error || `${spec.displayName} test failed.`,
      error: res.error,
      preview: res.success ? JSON.stringify(res.data, null, 2).slice(0, 600) : undefined,
    };
  },

  async isToolEnabledAndAvailable(toolName: string): Promise<boolean> {
    await initVariablesStorage();
    await ensureHydrated();
    const spec = TOOL_SPECS.find((t) => t.name === toolName);
    if (!spec) return false;
    const avail = await spec.isAvailable();
    if (!avail.available) return false;
    return togglesMap.has(toolName) ? Boolean(togglesMap.get(toolName)) : spec.defaultEnabled;
  },

  async getEnabledGeminiDeclarations(): Promise<{
    declarations: Array<{ name: string; description: string; parameters: any }>;
    toolNames: string[];
  }> {
    await initVariablesStorage();
    await ensureHydrated();
    const declarations: Array<{ name: string; description: string; parameters: any }> = [];
    const toolNames: string[] = [];

    const checks = await Promise.all(
      TOOL_SPECS.map(async (spec) => ({
        spec,
        avail: await spec.isAvailable(),
      }))
    );

    for (const { spec, avail } of checks) {
      const enabled = togglesMap.has(spec.name) ? Boolean(togglesMap.get(spec.name)) : spec.defaultEnabled;
      if (avail.available && enabled) {
        declarations.push({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
        });
        toolNames.push(spec.name);
      }
    }

    return { declarations, toolNames };
  },

  async executeTool(
    toolName: string,
    args: Record<string, any> = {},
    messageId?: string
  ): Promise<ClientToolExecutionResult> {
    await initVariablesStorage();
    await ensureHydrated();
    const startedAt = Date.now();
    const spec = TOOL_SPECS.find((t) => t.name === toolName);
    if (!spec) {
      return {
        success: false,
        toolName,
        error: `Tool '${toolName}' is not registered.`,
        executionTimeMs: 0,
      };
    }

    const avail = await spec.isAvailable();
    if (!avail.available) {
      recordToolStat(toolName, false, 0, avail.reason);
      return {
        success: false,
        toolName,
        error: avail.reason || `${toolName} is unavailable.`,
        executionTimeMs: 0,
      };
    }

    try {
      const result = await spec.execute(args || {}, messageId);
      const durationMs = result.executionTimeMs || Date.now() - startedAt;
      recordToolStat(toolName, result.success, durationMs, result.error);
      LocalUsageTracker.recordAICall({
        provider: 'local_tool',
        model: toolName,
        purpose: 'tool_execution',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        usageStatus: 'UNKNOWN',
        durationMs,
        status: result.success ? 'ok' : 'error',
        messageId,
        errorMessage: result.error,
      });
      return result;
    } catch (err: any) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err?.message || `Failed to run ${toolName}`;
      recordToolStat(toolName, false, durationMs, errMsg);
      LocalErrorLog.record({ source: toolName, message: errMsg });
      LocalUsageTracker.recordAICall({
        provider: 'local_tool',
        model: toolName,
        purpose: 'tool_execution',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        usageStatus: 'UNKNOWN',
        durationMs,
        status: 'error',
        messageId,
        errorMessage: errMsg,
      });
      return {
        success: false,
        toolName,
        error: errMsg,
        executionTimeMs: durationMs,
      };
    }
  },
};
