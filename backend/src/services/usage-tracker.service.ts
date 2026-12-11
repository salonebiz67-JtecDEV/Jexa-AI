import crypto from 'node:crypto';
import { ErrorLogService } from './error-log.service';

export type UsagePurpose =
  | 'chat'
  | 'tool_round'
  | 'memory_extraction'
  | 'style_learner'
  | 'search_decision'
  | 'title_generation'
  | 'voice_tts'
  | 'live_voice'
  | 'tool_execution'
  | 'tavily_search';

export type UsageStatus = 'ok' | 'rate_limited' | 'error';
export type UsageStatusLabel = 'VERIFIED' | 'ESTIMATED' | 'UNKNOWN';

export interface AIUsageEntry {
  id: string;
  timestampMs: number;
  createdAt: string;
  provider: string;
  model: string;
  purpose: UsagePurpose;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: UsageStatusLabel;
  estimationMethod?: string;
  durationMs: number;
  status: UsageStatus;
  messageId?: string;
  attemptNumber?: number;
  isRetry?: boolean;
  isFailover?: boolean;
  failoverFromModel?: string;
  toolName?: string;
  tavilyCredits?: number;
  errorStatusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: string;
  metadata?: Record<string, any>;
}

export interface RecordAICallParams {
  provider: string;
  model: string;
  purpose: UsagePurpose;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  isEstimated?: boolean;
  usageStatus?: UsageStatusLabel;
  estimationMethod?: string;
  durationMs: number;
  status: UsageStatus;
  messageId?: string;
  attemptNumber?: number;
  isRetry?: boolean;
  isFailover?: boolean;
  failoverFromModel?: string;
  promptChars?: number;
  completionChars?: number;
  errorStatusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: string;
  metadata?: Record<string, any>;
}

export interface MinuteBucket {
  minute: string;
  timestampMs: number;
  requests: number;
  succeeded: number;
  failed: number;
  tokens: number;
  estimatedTokens: number;
  errors: number;
}

export interface DayBucket {
  date: string;
  timestampMs: number;
  requests: number;
  tokens: number;
  estimatedTokens: number;
  credits: number;
  errors: number;
}

export interface UsageCallEntryView {
  id: string;
  messageId?: string;
  provider: string;
  model: string;
  purpose: UsagePurpose;
  status: UsageStatus;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  isEstimated: boolean;
  statusLabel: UsageStatusLabel;
  estimationMethod?: string;
  attemptNumber?: number;
  isRetry?: boolean;
  isFailover?: boolean;
  failoverFromModel?: string;
  durationMs: number;
  timestampMs: number;
  createdAt: string;
  errorStatusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: string;
}

export interface MessageToolExecutionView {
  id: string;
  toolName: string;
  durationMs: number;
  status: UsageStatus;
  timestampMs: number;
  errorMessage?: string;
}

export interface MessageUsageGroup {
  messageId: string;
  startedAtMs: number;
  lastCallAtMs: number;
  totalDurationMs: number;
  apiCallsCount: number;
  toolExecutionsCount: number;
  succeededCalls: number;
  failedCalls: number;
  rateLimitedCalls: number;
  hasFailover: boolean;
  hasRetry: boolean;
  modelsUsed: string[];
  verifiedTokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  estimatedTokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  unknownCallsCount: number;
  calls: UsageCallEntryView[];
  tools: MessageToolExecutionView[];
}

export interface ModelUsageBreakdown {
  model: string;
  provider: string;
  lastMinute: {
    requests: number;
    succeeded: number;
    failed: number;
    tokens: number;
    estimatedTokens: number;
    unknownCalls: number;
  };
  today: {
    requests: number;
    succeeded: number;
    failed: number;
    rateLimited: number;
    tokens: number;
    estimatedTokens: number;
    unknownCalls: number;
  };
  total: {
    requests: number;
    succeeded: number;
    failed: number;
    rateLimited: number;
    tokens: number;
    estimatedTokens: number;
    unknownCalls: number;
  };
}

export interface UsageSummaryResponse {
  source: 'backend' | 'local';
  serverStartedAtMs: number;
  serverStartedAt: string;
  verified: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    requests: number;
  };
  estimated: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    requests: number;
    method: string;
  };
  unknown: {
    requests: number;
    failedRequests: number;
  };
  callsPerMessage: number;
  uniqueMessagesCount: number;
  toolExecutionsCount: number;
  lastMinute: {
    requests: number;
    succeededRequests: number;
    failedRequests: number;
    rateLimit429Count: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedTokens: number;
    unknownRequests: number;
  };
  busiestSecond: {
    timestampMs: number;
    requests: number;
    tokens: number;
  };
  busiestMinute: {
    timestampMs: number;
    requests: number;
    tokens: number;
  };
  last30Minutes: MinuteBucket[];
  today: {
    requests: number;
    succeededRequests: number;
    failedRequests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedTokens: number;
    unknownRequests: number;
    tavilyCredits: number;
    rateLimit429Count: number;
  };
  overall: {
    requests: number;
    succeededRequests: number;
    failedRequests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedTokens: number;
    unknownRequests: number;
    rateLimit429Count: number;
  };
  last14Days: DayBucket[];
  byPurpose: Record<
    string,
    {
      requests: number;
      succeeded: number;
      failed: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      estimatedTokens: number;
      unknownRequests: number;
      errors: number;
    }
  >;
  byProvider: Record<string, Record<string, { requests: number; tokens: number; estimatedTokens: number; errors: number }>>;
  byModel: ModelUsageBreakdown[];
  messageGroups: MessageUsageGroup[];
  rateLimit429Count: number;
  mostExpensiveMessages: UsageCallEntryView[];
  recentCalls: UsageCallEntryView[];
  failedCalls: UsageCallEntryView[];
  tavilyCreditsThisMonth: number;
  totalEntriesRecorded: number;
}

function scrubErrorText(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return ErrorLogService.scrubSecrets(trimmed).slice(0, 2000);
}

function toEntryView(e: AIUsageEntry): UsageCallEntryView {
  return {
    id: e.id,
    messageId: e.messageId,
    provider: e.provider,
    model: e.model,
    purpose: e.purpose,
    status: e.status,
    totalTokens: e.totalTokens,
    promptTokens: e.promptTokens,
    completionTokens: e.completionTokens,
    isEstimated: e.isEstimated,
    statusLabel: e.usageStatus,
    estimationMethod: e.estimationMethod,
    attemptNumber: e.attemptNumber,
    isRetry: e.isRetry,
    isFailover: e.isFailover,
    failoverFromModel: e.failoverFromModel,
    durationMs: e.durationMs,
    timestampMs: e.timestampMs,
    createdAt: e.createdAt,
    errorStatusCode: e.errorStatusCode,
    errorCode: e.errorCode,
    errorMessage: e.errorMessage,
    errorDetails: e.errorDetails,
  };
}

export class UsageTracker {
  private static readonly MAX_MEMORY_ENTRIES = 2000;
  private static readonly serverStartedAtMs = Date.now();
  private static readonly serverStartedAt = new Date(UsageTracker.serverStartedAtMs).toISOString();
  private static inMemoryLog: AIUsageEntry[] = [];

  /**
   * Clears in-memory usage entries (intended for unit/integration tests).
   */
  public static resetForTesting(): void {
    this.inMemoryLog = [];
  }

  /**
   * Records an AI invocation in-memory with strict separation between
   * VERIFIED (provider usageMetadata), ESTIMATED (chars/4), and UNKNOWN (failed/unavailable).
   * NEVER throws and never blocks the event loop.
   */
  public static recordAICall(params: RecordAICallParams): void {
    try {
      const now = Date.now();
      const status: UsageStatus = params.status || 'ok';
      const isFailed = status === 'error' || status === 'rate_limited';

      const hasExplicitProviderCounts =
        typeof params.promptTokens === 'number' &&
        Number.isFinite(params.promptTokens) &&
        typeof params.completionTokens === 'number' &&
        Number.isFinite(params.completionTokens);

      let usageStatus: UsageStatusLabel;
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let isEstimated = false;
      let estimationMethod: string | undefined;

      if (params.usageStatus === 'UNKNOWN') {
        usageStatus = 'UNKNOWN';
      } else if (
        params.usageStatus === 'VERIFIED' ||
        (params.isEstimated === false && hasExplicitProviderCounts)
      ) {
        usageStatus = 'VERIFIED';
        promptTokens = Math.max(0, Math.round(params.promptTokens ?? 0));
        completionTokens = Math.max(0, Math.round(params.completionTokens ?? 0));
        totalTokens =
          typeof params.totalTokens === 'number' && Number.isFinite(params.totalTokens)
            ? Math.max(0, Math.round(params.totalTokens))
            : promptTokens + completionTokens;
        isEstimated = false;
      } else if (isFailed) {
        // Failed requests MUST NOT fabricate billed estimates from character length
        // unless the provider explicitly supplied usageMetadata.
        usageStatus = 'UNKNOWN';
        promptTokens = 0;
        completionTokens = 0;
        totalTokens = 0;
        isEstimated = false;
      } else {
        // Succeeded / partial call where provider omitted complete usageMetadata
        usageStatus = 'ESTIMATED';
        isEstimated = true;
        estimationMethod = params.estimationMethod || 'chars_div_4';

        if (typeof params.promptTokens === 'number' && Number.isFinite(params.promptTokens)) {
          promptTokens = Math.max(0, Math.round(params.promptTokens));
        } else if (typeof params.promptChars === 'number' && params.promptChars > 0) {
          promptTokens = Math.max(1, Math.ceil(params.promptChars / 4));
        }

        if (typeof params.completionTokens === 'number' && Number.isFinite(params.completionTokens)) {
          completionTokens = Math.max(0, Math.round(params.completionTokens));
        } else if (typeof params.completionChars === 'number' && params.completionChars > 0) {
          completionTokens = Math.ceil(params.completionChars / 4);
        }

        totalTokens =
          typeof params.totalTokens === 'number' && Number.isFinite(params.totalTokens)
            ? Math.max(0, Math.round(params.totalTokens))
            : promptTokens + completionTokens;
      }

      const errorMessage = scrubErrorText(
        params.errorMessage || (typeof params.metadata?.error === 'string' ? params.metadata.error : undefined)
      );
      const errorDetails = scrubErrorText(params.errorDetails);

      const entry: AIUsageEntry = {
        id: crypto.randomUUID(),
        timestampMs: now,
        createdAt: new Date(now).toISOString(),
        provider: params.provider || 'unknown',
        model: params.model || 'unknown',
        purpose: params.purpose,
        promptTokens,
        completionTokens,
        totalTokens,
        isEstimated,
        usageStatus,
        estimationMethod,
        durationMs: Math.max(0, Math.round(params.durationMs || 0)),
        status,
        messageId: params.messageId,
        attemptNumber: params.attemptNumber,
        isRetry: params.isRetry,
        isFailover: params.isFailover,
        failoverFromModel: params.failoverFromModel,
        errorStatusCode: params.errorStatusCode,
        errorCode: params.errorCode,
        errorMessage,
        errorDetails,
        metadata: params.metadata ? ErrorLogService.scrubObject(params.metadata) : undefined,
      };

      this.addEntry(entry);
    } catch (err: any) {
      console.warn('[UsageTracker] Failed to record AI call:', err.message);
    }
  }

  /**
   * Records a local/server tool execution (name, duration, success)
   * Kept completely separate from Gemini API call counts and token totals.
   */
  public static recordToolExecution(
    toolName: string,
    durationMs: number,
    success: boolean,
    error?: string,
    messageId?: string
  ): void {
    try {
      const now = Date.now();
      const cleanError = scrubErrorText(error);
      const entry: AIUsageEntry = {
        id: crypto.randomUUID(),
        timestampMs: now,
        createdAt: new Date(now).toISOString(),
        provider: 'tool',
        model: toolName,
        purpose: 'tool_execution',
        toolName,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: false,
        usageStatus: 'UNKNOWN',
        durationMs: Math.max(0, Math.round(durationMs || 0)),
        status: success ? 'ok' : 'error',
        messageId,
        errorMessage: cleanError,
        metadata: cleanError ? { error: cleanError } : undefined,
      };

      this.addEntry(entry);
    } catch (err: any) {
      console.warn('[UsageTracker] Failed to record tool execution:', err.message);
    }
  }

  /**
   * Records a Tavily search call with its credits.
   * Kept separate from Gemini token counts.
   */
  public static recordTavilyCall(
    query: string,
    credits: number,
    durationMs: number,
    success: boolean,
    error?: string
  ): void {
    try {
      const now = Date.now();
      const cleanError = scrubErrorText(error);
      const entry: AIUsageEntry = {
        id: crypto.randomUUID(),
        timestampMs: now,
        createdAt: new Date(now).toISOString(),
        provider: 'tavily',
        model: 'tavily-search',
        purpose: 'tavily_search',
        tavilyCredits: credits || 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        isEstimated: false,
        usageStatus: 'UNKNOWN',
        durationMs: Math.max(0, Math.round(durationMs || 0)),
        status: success ? 'ok' : 'error',
        errorMessage: cleanError,
        metadata: { queryLength: query.length, error: cleanError },
      };

      this.addEntry(entry);
    } catch (err: any) {
      console.warn('[UsageTracker] Failed to record Tavily call:', err.message);
    }
  }

  /**
   * Adds entry to in-memory circular buffer
   */
  private static addEntry(entry: AIUsageEntry): void {
    this.inMemoryLog.push(entry);
    if (this.inMemoryLog.length > this.MAX_MEMORY_ENTRIES) {
      this.inMemoryLog = this.inMemoryLog.slice(-this.MAX_MEMORY_ENTRIES);
    }
  }

  /**
   * Computes honest analytics summary since server start with zero mixing
   * between VERIFIED provider tokens, ESTIMATED approximations, and UNKNOWN calls.
   */
  public static getSummary(): UsageSummaryResponse {
    const now = Date.now();
    const oneMinuteAgo = now - 60 * 1000;
    const thirtyMinutesAgo = now - 30 * 60 * 1000;

    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const startOfTodayMs = startOfToday.getTime();

    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);
    const startOfMonthMs = startOfMonth.getTime();

    // Global VERIFIED / ESTIMATED / UNKNOWN aggregates (AI calls only)
    let verifiedPrompt = 0;
    let verifiedComp = 0;
    let verifiedTotal = 0;
    let verifiedReqs = 0;

    let estimatedPrompt = 0;
    let estimatedComp = 0;
    let estimatedTotal = 0;
    let estimatedReqs = 0;

    let unknownReqs = 0;
    let unknownFailedReqs = 0;
    let toolExecutionsCount = 0;

    // 1. Last minute aggregates (AI calls only; tokens = VERIFIED ONLY)
    let lastMinReqs = 0;
    let lastMinSucceeded = 0;
    let lastMinFailed = 0;
    let lastMin429 = 0;
    let lastMinPrompt = 0;
    let lastMinComp = 0;
    let lastMinTotal = 0;
    let lastMinEstimated = 0;
    let lastMinUnknown = 0;

    // 2. Today aggregates (AI calls only; tokens = VERIFIED ONLY)
    let todayReqs = 0;
    let todaySucceeded = 0;
    let todayFailed = 0;
    let todayPrompt = 0;
    let todayComp = 0;
    let todayTotal = 0;
    let todayEstimated = 0;
    let todayUnknown = 0;
    let todayCredits = 0;
    let today429s = 0;

    // 3. Overall since server start (AI calls only; tokens = VERIFIED ONLY)
    let overallReqs = 0;
    let overallSucceeded = 0;
    let overallFailed = 0;
    let overallPrompt = 0;
    let overallComp = 0;
    let overallTotal = 0;
    let overallEstimated = 0;
    let overallUnknown = 0;
    let total429s = 0;

    // 4. Monthly Tavily credits
    let tavilyCreditsThisMonth = 0;

    // 5. Purpose & Provider & Model Breakdowns
    const byPurpose: UsageSummaryResponse['byPurpose'] = {};
    const byProvider: UsageSummaryResponse['byProvider'] = {};
    const modelMap = new Map<string, ModelUsageBreakdown>();
    const messageGroupMap = new Map<string, MessageUsageGroup>();

    // 6. Sliding second & minute peak detectors (verified tokens)
    const secondBuckets = new Map<number, { requests: number; tokens: number }>();
    const minuteBucketsAll = new Map<number, { requests: number; tokens: number }>();

    // 7. Last 30 minutes 1-minute buckets
    const last30Minutes: MinuteBucket[] = [];
    for (let i = 29; i >= 0; i--) {
      const bucketTime = Math.floor((now - i * 60 * 1000) / 60000) * 60000;
      const d = new Date(bucketTime);
      const hours = String(d.getHours()).padStart(2, '0');
      const mins = String(d.getMinutes()).padStart(2, '0');
      last30Minutes.push({
        minute: `${hours}:${mins}`,
        timestampMs: bucketTime,
        requests: 0,
        succeeded: 0,
        failed: 0,
        tokens: 0,
        estimatedTokens: 0,
        errors: 0,
      });
    }

    // 8. Last 14 days buckets
    const last14Days: DayBucket[] = [];
    for (let i = 13; i >= 0; i--) {
      const dayTime = new Date(startOfTodayMs - i * 86400 * 1000);
      const dateStr = dayTime.toISOString().slice(5, 10);
      last14Days.push({
        date: dateStr,
        timestampMs: dayTime.getTime(),
        requests: 0,
        tokens: 0,
        estimatedTokens: 0,
        credits: 0,
        errors: 0,
      });
    }

    const ensureMessageGroup = (messageId: string, timestampMs: number): MessageUsageGroup => {
      let grp = messageGroupMap.get(messageId);
      if (!grp) {
        grp = {
          messageId,
          startedAtMs: timestampMs,
          lastCallAtMs: timestampMs,
          totalDurationMs: 0,
          apiCallsCount: 0,
          toolExecutionsCount: 0,
          succeededCalls: 0,
          failedCalls: 0,
          rateLimitedCalls: 0,
          hasFailover: false,
          hasRetry: false,
          modelsUsed: [],
          verifiedTokens: { prompt: 0, completion: 0, total: 0 },
          estimatedTokens: { prompt: 0, completion: 0, total: 0 },
          unknownCallsCount: 0,
          calls: [],
          tools: [],
        };
        messageGroupMap.set(messageId, grp);
      }
      grp.startedAtMs = Math.min(grp.startedAtMs, timestampMs);
      grp.lastCallAtMs = Math.max(grp.lastCallAtMs, timestampMs);
      return grp;
    };

    for (const entry of this.inMemoryLog) {
      const isRateLimited = entry.status === 'rate_limited';
      const isFailed = entry.status === 'error' || isRateLimited;
      const isSucceeded = entry.status === 'ok';
      const isToolExecution = entry.purpose === 'tool_execution';
      const isTavily = entry.purpose === 'tavily_search';
      const isAiCall = !isToolExecution && !isTavily;

      const isVerified = entry.usageStatus === 'VERIFIED';
      const isEstimated = entry.usageStatus === 'ESTIMATED';
      const isUnknown = entry.usageStatus === 'UNKNOWN';

      if (isToolExecution) {
        toolExecutionsCount++;
        if (entry.messageId) {
          const grp = ensureMessageGroup(entry.messageId, entry.timestampMs);
          grp.toolExecutionsCount++;
          grp.tools.push({
            id: entry.id,
            toolName: entry.toolName || entry.model,
            durationMs: entry.durationMs,
            status: entry.status,
            timestampMs: entry.timestampMs,
            errorMessage: entry.errorMessage,
          });
        }
      }

      // Purpose breakdown (AI + tool_execution + tavily_search; tokens strictly verified vs estimated)
      if (!byPurpose[entry.purpose]) {
        byPurpose[entry.purpose] = {
          requests: 0,
          succeeded: 0,
          failed: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimatedTokens: 0,
          unknownRequests: 0,
          errors: 0,
        };
      }
      byPurpose[entry.purpose].requests++;
      if (isSucceeded) byPurpose[entry.purpose].succeeded++;
      if (isFailed) {
        byPurpose[entry.purpose].failed++;
        byPurpose[entry.purpose].errors++;
      }
      if (isVerified) {
        byPurpose[entry.purpose].promptTokens += entry.promptTokens;
        byPurpose[entry.purpose].completionTokens += entry.completionTokens;
        byPurpose[entry.purpose].totalTokens += entry.totalTokens;
      } else if (isEstimated) {
        byPurpose[entry.purpose].estimatedTokens += entry.totalTokens;
      } else if (isAiCall) {
        byPurpose[entry.purpose].unknownRequests++;
      }

      // Monthly Tavily credits
      if (entry.timestampMs >= startOfMonthMs && entry.tavilyCredits) {
        tavilyCreditsThisMonth += entry.tavilyCredits;
      }
      if (entry.timestampMs >= startOfTodayMs && entry.tavilyCredits) {
        todayCredits += entry.tavilyCredits;
      }

      // Do NOT include tool_execution or tavily_search in Gemini API call / token aggregates
      if (!isAiCall) {
        continue;
      }

      const vPrompt = isVerified ? entry.promptTokens : 0;
      const vComp = isVerified ? entry.completionTokens : 0;
      const vTotal = isVerified ? entry.totalTokens : 0;
      const eTotal = isEstimated ? entry.totalTokens : 0;

      if (isVerified) {
        verifiedReqs++;
        verifiedPrompt += vPrompt;
        verifiedComp += vComp;
        verifiedTotal += vTotal;
      } else if (isEstimated) {
        estimatedReqs++;
        estimatedPrompt += entry.promptTokens;
        estimatedComp += entry.completionTokens;
        estimatedTotal += eTotal;
      } else {
        unknownReqs++;
        if (isFailed) unknownFailedReqs++;
      }

      // Per-user-message grouping
      if (entry.messageId) {
        const grp = ensureMessageGroup(entry.messageId, entry.timestampMs);
        grp.apiCallsCount++;
        grp.totalDurationMs += entry.durationMs;
        if (isSucceeded) grp.succeededCalls++;
        if (isFailed) grp.failedCalls++;
        if (isRateLimited) grp.rateLimitedCalls++;
        if (entry.isFailover) grp.hasFailover = true;
        if (entry.isRetry) grp.hasRetry = true;
        if (entry.model && !grp.modelsUsed.includes(entry.model)) {
          grp.modelsUsed.push(entry.model);
        }
        if (isVerified) {
          grp.verifiedTokens.prompt += vPrompt;
          grp.verifiedTokens.completion += vComp;
          grp.verifiedTokens.total += vTotal;
        } else if (isEstimated) {
          grp.estimatedTokens.prompt += entry.promptTokens;
          grp.estimatedTokens.completion += entry.completionTokens;
          grp.estimatedTokens.total += eTotal;
        } else {
          grp.unknownCallsCount++;
        }
        grp.calls.push(toEntryView(entry));
      }

      overallReqs++;
      if (isSucceeded) overallSucceeded++;
      if (isFailed) overallFailed++;
      if (isRateLimited) total429s++;
      overallPrompt += vPrompt;
      overallComp += vComp;
      overallTotal += vTotal;
      overallEstimated += eTotal;
      if (isUnknown) overallUnknown++;

      // Last minute
      if (entry.timestampMs >= oneMinuteAgo) {
        lastMinReqs++;
        if (isSucceeded) lastMinSucceeded++;
        if (isFailed) lastMinFailed++;
        if (isRateLimited) lastMin429++;
        lastMinPrompt += vPrompt;
        lastMinComp += vComp;
        lastMinTotal += vTotal;
        lastMinEstimated += eTotal;
        if (isUnknown) lastMinUnknown++;
      }

      // Today
      if (entry.timestampMs >= startOfTodayMs) {
        todayReqs++;
        if (isSucceeded) todaySucceeded++;
        if (isFailed) todayFailed++;
        todayPrompt += vPrompt;
        todayComp += vComp;
        todayTotal += vTotal;
        todayEstimated += eTotal;
        if (isUnknown) todayUnknown++;
        if (isRateLimited) today429s++;
      }

      // Provider & model breakdown
      if (!byProvider[entry.provider]) {
        byProvider[entry.provider] = {};
      }
      if (!byProvider[entry.provider][entry.model]) {
        byProvider[entry.provider][entry.model] = { requests: 0, tokens: 0, estimatedTokens: 0, errors: 0 };
      }
      byProvider[entry.provider][entry.model].requests++;
      byProvider[entry.provider][entry.model].tokens += vTotal;
      byProvider[entry.provider][entry.model].estimatedTokens += eTotal;
      if (isFailed) byProvider[entry.provider][entry.model].errors++;

      const modelKey = `${entry.provider}:${entry.model}`;
      let mStats = modelMap.get(modelKey);
      if (!mStats) {
        mStats = {
          model: entry.model,
          provider: entry.provider,
          lastMinute: { requests: 0, succeeded: 0, failed: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
          today: { requests: 0, succeeded: 0, failed: 0, rateLimited: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
          total: { requests: 0, succeeded: 0, failed: 0, rateLimited: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
        };
        modelMap.set(modelKey, mStats);
      }
      mStats.total.requests++;
      if (isSucceeded) mStats.total.succeeded++;
      if (isFailed) mStats.total.failed++;
      if (isRateLimited) mStats.total.rateLimited++;
      mStats.total.tokens += vTotal;
      mStats.total.estimatedTokens += eTotal;
      if (isUnknown) mStats.total.unknownCalls++;

      if (entry.timestampMs >= oneMinuteAgo) {
        mStats.lastMinute.requests++;
        if (isSucceeded) mStats.lastMinute.succeeded++;
        if (isFailed) mStats.lastMinute.failed++;
        mStats.lastMinute.tokens += vTotal;
        mStats.lastMinute.estimatedTokens += eTotal;
        if (isUnknown) mStats.lastMinute.unknownCalls++;
      }

      if (entry.timestampMs >= startOfTodayMs) {
        mStats.today.requests++;
        if (isSucceeded) mStats.today.succeeded++;
        if (isFailed) mStats.today.failed++;
        if (isRateLimited) mStats.today.rateLimited++;
        mStats.today.tokens += vTotal;
        mStats.today.estimatedTokens += eTotal;
        if (isUnknown) mStats.today.unknownCalls++;
      }

      // Peak second & minute (verified tokens only)
      const secKey = Math.floor(entry.timestampMs / 1000) * 1000;
      const secData = secondBuckets.get(secKey) || { requests: 0, tokens: 0 };
      secData.requests++;
      secData.tokens += vTotal;
      secondBuckets.set(secKey, secData);

      const minKey = Math.floor(entry.timestampMs / 60000) * 60000;
      const minData = minuteBucketsAll.get(minKey) || { requests: 0, tokens: 0 };
      minData.requests++;
      minData.tokens += vTotal;
      minuteBucketsAll.set(minKey, minData);

      // 30 min bucket
      if (entry.timestampMs >= thirtyMinutesAgo) {
        const bucketIndex = last30Minutes.findIndex(
          (b) => entry.timestampMs >= b.timestampMs && entry.timestampMs < b.timestampMs + 60000
        );
        if (bucketIndex !== -1) {
          last30Minutes[bucketIndex].requests++;
          if (isSucceeded) last30Minutes[bucketIndex].succeeded++;
          if (isFailed) {
            last30Minutes[bucketIndex].failed++;
            last30Minutes[bucketIndex].errors++;
          }
          last30Minutes[bucketIndex].tokens += vTotal;
          last30Minutes[bucketIndex].estimatedTokens += eTotal;
        }
      }

      // 14 day bucket
      const dayIndex = last14Days.findIndex(
        (d) => entry.timestampMs >= d.timestampMs && entry.timestampMs < d.timestampMs + 86400 * 1000
      );
      if (dayIndex !== -1) {
        last14Days[dayIndex].requests++;
        last14Days[dayIndex].tokens += vTotal;
        last14Days[dayIndex].estimatedTokens += eTotal;
        if (entry.tavilyCredits) last14Days[dayIndex].credits += entry.tavilyCredits;
        if (isFailed) last14Days[dayIndex].errors++;
      }
    }

    // Find busiest second
    let busiestSecond = { timestampMs: now, requests: 0, tokens: 0 };
    for (const [ts, data] of secondBuckets.entries()) {
      if (data.requests > busiestSecond.requests || (data.requests === busiestSecond.requests && data.tokens > busiestSecond.tokens)) {
        busiestSecond = { timestampMs: ts, requests: data.requests, tokens: data.tokens };
      }
    }

    // Find busiest minute
    let busiestMinute = { timestampMs: now, requests: 0, tokens: 0 };
    for (const [ts, data] of minuteBucketsAll.entries()) {
      if (data.requests > busiestMinute.requests || (data.requests === busiestMinute.requests && data.tokens > busiestMinute.tokens)) {
        busiestMinute = { timestampMs: ts, requests: data.requests, tokens: data.tokens };
      }
    }

    const aiOnlyEntries = this.inMemoryLog.filter(
      (e) => e.purpose !== 'tool_execution' && e.purpose !== 'tavily_search'
    );

    const expensiveCandidates = aiOnlyEntries
      .filter((e) => e.usageStatus === 'VERIFIED' && e.totalTokens > 0)
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 15)
      .map(toEntryView);

    const recentCalls = aiOnlyEntries
      .slice(-50)
      .reverse()
      .map(toEntryView);

    const failedCalls = this.inMemoryLog
      .filter((e) => e.status === 'error' || e.status === 'rate_limited')
      .slice(-50)
      .reverse()
      .map(toEntryView);

    const byModel = Array.from(modelMap.values()).sort((a, b) => b.total.requests - a.total.requests);

    const messageGroups = Array.from(messageGroupMap.values())
      .filter((g) => g.apiCallsCount > 0 || g.toolExecutionsCount > 0)
      .sort((a, b) => b.lastCallAtMs - a.lastCallAtMs)
      .slice(0, 40);

    const aiMessageGroups = messageGroups.filter((g) => g.apiCallsCount > 0);
    const totalGroupedAiCalls = aiMessageGroups.reduce((acc, g) => acc + g.apiCallsCount, 0);
    const callsPerMessage =
      aiMessageGroups.length > 0
        ? Number((totalGroupedAiCalls / aiMessageGroups.length).toFixed(2))
        : 0;

    return {
      source: 'backend',
      serverStartedAtMs: this.serverStartedAtMs,
      serverStartedAt: this.serverStartedAt,
      verified: {
        promptTokens: verifiedPrompt,
        completionTokens: verifiedComp,
        totalTokens: verifiedTotal,
        requests: verifiedReqs,
      },
      estimated: {
        promptTokens: estimatedPrompt,
        completionTokens: estimatedComp,
        totalTokens: estimatedTotal,
        requests: estimatedReqs,
        method: 'chars_div_4',
      },
      unknown: {
        requests: unknownReqs,
        failedRequests: unknownFailedReqs,
      },
      callsPerMessage,
      uniqueMessagesCount: aiMessageGroups.length,
      toolExecutionsCount,
      lastMinute: {
        requests: lastMinReqs,
        succeededRequests: lastMinSucceeded,
        failedRequests: lastMinFailed,
        rateLimit429Count: lastMin429,
        promptTokens: lastMinPrompt,
        completionTokens: lastMinComp,
        totalTokens: lastMinTotal,
        estimatedTokens: lastMinEstimated,
        unknownRequests: lastMinUnknown,
      },
      busiestSecond,
      busiestMinute,
      last30Minutes,
      today: {
        requests: todayReqs,
        succeededRequests: todaySucceeded,
        failedRequests: todayFailed,
        promptTokens: todayPrompt,
        completionTokens: todayComp,
        totalTokens: todayTotal,
        estimatedTokens: todayEstimated,
        unknownRequests: todayUnknown,
        tavilyCredits: todayCredits,
        rateLimit429Count: today429s,
      },
      overall: {
        requests: overallReqs,
        succeededRequests: overallSucceeded,
        failedRequests: overallFailed,
        promptTokens: overallPrompt,
        completionTokens: overallComp,
        totalTokens: overallTotal,
        estimatedTokens: overallEstimated,
        unknownRequests: overallUnknown,
        rateLimit429Count: total429s,
      },
      last14Days,
      byPurpose,
      byProvider,
      byModel,
      messageGroups,
      rateLimit429Count: total429s,
      mostExpensiveMessages: expensiveCandidates,
      recentCalls,
      failedCalls,
      tavilyCreditsThisMonth,
      totalEntriesRecorded: this.inMemoryLog.length,
    };
  }
}
