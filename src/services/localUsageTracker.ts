import { safeStorage } from './storage';
import { localChatDb } from './localChatDb';

export type LocalUsagePurpose =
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

export type LocalUsageStatus = 'ok' | 'rate_limited' | 'error';
export type LocalUsageStatusLabel = 'VERIFIED' | 'ESTIMATED' | 'UNKNOWN';

export interface LocalUsageEntry {
  id: string;
  timestampMs: number;
  createdAt: string;
  provider: string;
  model: string;
  purpose: LocalUsagePurpose;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: LocalUsageStatusLabel;
  estimationMethod?: string;
  durationMs: number;
  status: LocalUsageStatus;
  messageId?: string;
  attemptNumber?: number;
  isRetry?: boolean;
  isFailover?: boolean;
  failoverFromModel?: string;
  errorStatusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: string;
}

export interface RecordLocalAICallParams {
  provider: string;
  model: string;
  purpose: LocalUsagePurpose;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  isEstimated?: boolean;
  usageStatus?: LocalUsageStatusLabel;
  estimationMethod?: string;
  durationMs: number;
  status: LocalUsageStatus;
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
}

const LOCAL_USAGE_STORAGE_KEY = 'jexa_local_usage_log_v2';
const MAX_LOCAL_ENTRIES = 500;

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `loc-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function scrubClientErrorText(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Strip any accidental key tokens (AIza..., sk-..., Bearer ...)
  return trimmed
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-_.~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_KEY]')
    .slice(0, 1000);
}

function loadPersistedEntries(): LocalUsageEntry[] {
  try {
    const raw = safeStorage.getItem(LOCAL_USAGE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(-MAX_LOCAL_ENTRIES);
  } catch {
    return [];
  }
}

export class LocalUsageTracker {
  private static readonly startedAtMs = Date.now();
  private static readonly startedAt = new Date(LocalUsageTracker.startedAtMs).toISOString();
  private static entries: LocalUsageEntry[] = loadPersistedEntries();

  public static hydrateEntries(entries: LocalUsageEntry[]): void {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const byId = new Map<string, LocalUsageEntry>();
    for (const item of entries) {
      if (item?.id) byId.set(item.id, item);
    }
    for (const item of this.entries) {
      if (item?.id) byId.set(item.id, item);
    }
    this.entries = Array.from(byId.values())
      .sort((a, b) => a.timestampMs - b.timestampMs)
      .slice(-MAX_LOCAL_ENTRIES);
  }

  public static getEntries(): LocalUsageEntry[] {
    return [...this.entries];
  }

  private static persist(latestEntry?: LocalUsageEntry): void {
    try {
      safeStorage.setItem(LOCAL_USAGE_STORAGE_KEY, JSON.stringify(this.entries.slice(-MAX_LOCAL_ENTRIES)));
    } catch {
      // Ignore storage quota errors
    }
    if (latestEntry) {
      void localChatDb.appendUsageLog(latestEntry, MAX_LOCAL_ENTRIES).catch(() => {
        // Ignore IndexedDB quota errors
      });
    }
  }

  public static reset(): void {
    this.entries = [];
    try {
      safeStorage.removeItem(LOCAL_USAGE_STORAGE_KEY);
    } catch {
      // Ignore
    }
    void localChatDb.clearUsageLogs().catch(() => {
      // Ignore
    });
  }

  public static recordAICall(params: RecordLocalAICallParams): void {
    try {
      const now = Date.now();
      const status: LocalUsageStatus = params.status || 'ok';
      const isFailed = status === 'error' || status === 'rate_limited';

      const hasExplicitProviderCounts =
        typeof params.promptTokens === 'number' &&
        Number.isFinite(params.promptTokens) &&
        typeof params.completionTokens === 'number' &&
        Number.isFinite(params.completionTokens);

      let usageStatus: LocalUsageStatusLabel;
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
        usageStatus = 'UNKNOWN';
        promptTokens = 0;
        completionTokens = 0;
        totalTokens = 0;
        isEstimated = false;
      } else {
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

      const entry: LocalUsageEntry = {
        id: generateId(),
        timestampMs: now,
        createdAt: new Date(now).toISOString(),
        provider: params.provider || 'gemini',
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
        errorMessage: scrubClientErrorText(params.errorMessage),
        errorDetails: scrubClientErrorText(params.errorDetails),
      };

      this.entries.push(entry);
      if (this.entries.length > MAX_LOCAL_ENTRIES) {
        this.entries = this.entries.slice(-MAX_LOCAL_ENTRIES);
      }
      this.persist(entry);
    } catch {
      // Never break local chat flow
    }
  }

  public static getSummary() {
    const now = Date.now();
    const oneMinuteAgo = now - 60 * 1000;
    const thirtyMinutesAgo = now - 30 * 60 * 1000;

    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const startOfTodayMs = startOfToday.getTime();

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

    let lastMinReqs = 0;
    let lastMinSucceeded = 0;
    let lastMinFailed = 0;
    let lastMin429 = 0;
    let lastMinPrompt = 0;
    let lastMinComp = 0;
    let lastMinTotal = 0;
    let lastMinEstimated = 0;
    let lastMinUnknown = 0;

    let todayReqs = 0;
    let todaySucceeded = 0;
    let todayFailed = 0;
    let todayPrompt = 0;
    let todayComp = 0;
    let todayTotal = 0;
    let todayEstimated = 0;
    let todayUnknown = 0;
    let today429s = 0;

    let overallReqs = 0;
    let overallSucceeded = 0;
    let overallFailed = 0;
    let overallPrompt = 0;
    let overallComp = 0;
    let overallTotal = 0;
    let overallEstimated = 0;
    let overallUnknown = 0;
    let total429s = 0;
    let toolExecutionsCount = 0;
    let todayTavilyCredits = 0;
    let totalTavilyCredits = 0;

    const byPurpose: Record<string, any> = {};
    const byProvider: Record<string, any> = {};
    const modelMap = new Map<string, any>();
    const messageGroupMap = new Map<string, any>();

    const secondBuckets = new Map<number, { requests: number; tokens: number }>();
    const minuteBucketsAll = new Map<number, { requests: number; tokens: number }>();

    const last30Minutes = [] as Array<{
      minute: string;
      timestampMs: number;
      requests: number;
      succeeded: number;
      failed: number;
      tokens: number;
      estimatedTokens: number;
      errors: number;
    }>;
    for (let i = 29; i >= 0; i--) {
      const bucketTime = Math.floor((now - i * 60 * 1000) / 60000) * 60000;
      const d = new Date(bucketTime);
      last30Minutes.push({
        minute: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
        timestampMs: bucketTime,
        requests: 0,
        succeeded: 0,
        failed: 0,
        tokens: 0,
        estimatedTokens: 0,
        errors: 0,
      });
    }

    const last14Days = [] as Array<{
      date: string;
      timestampMs: number;
      requests: number;
      tokens: number;
      estimatedTokens: number;
      credits: number;
      errors: number;
    }>;
    for (let i = 13; i >= 0; i--) {
      const dayTime = new Date(startOfTodayMs - i * 86400 * 1000);
      last14Days.push({
        date: dayTime.toISOString().slice(5, 10),
        timestampMs: dayTime.getTime(),
        requests: 0,
        tokens: 0,
        estimatedTokens: 0,
        credits: 0,
        errors: 0,
      });
    }

    const toView = (e: LocalUsageEntry) => ({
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
    });

    const ensureMessageGroup = (entry: LocalUsageEntry) => {
      if (!entry.messageId) return null;
      let grp = messageGroupMap.get(entry.messageId);
      if (!grp) {
        grp = {
          messageId: entry.messageId,
          startedAtMs: entry.timestampMs,
          lastCallAtMs: entry.timestampMs,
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
        messageGroupMap.set(entry.messageId, grp);
      }
      grp.startedAtMs = Math.min(grp.startedAtMs, entry.timestampMs);
      grp.lastCallAtMs = Math.max(grp.lastCallAtMs, entry.timestampMs);
      return grp;
    };

    const apiEntries: LocalUsageEntry[] = [];

    for (const entry of this.entries) {
      const isRateLimited = entry.status === 'rate_limited';
      const isFailed = entry.status === 'error' || isRateLimited;
      const isSucceeded = entry.status === 'ok';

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

      if (entry.purpose === 'tool_execution') {
        toolExecutionsCount++;
        byPurpose[entry.purpose].requests++;
        if (isSucceeded) byPurpose[entry.purpose].succeeded++;
        if (isFailed) {
          byPurpose[entry.purpose].failed++;
          byPurpose[entry.purpose].errors++;
        }
        const grp = ensureMessageGroup(entry);
        if (grp) {
          grp.toolExecutionsCount++;
          grp.tools.push(toView(entry));
        }
        continue;
      }

      if (entry.purpose === 'tavily_search') {
        byPurpose[entry.purpose].requests++;
        if (isSucceeded) {
          byPurpose[entry.purpose].succeeded++;
          totalTavilyCredits++;
          if (entry.timestampMs >= startOfTodayMs) {
            todayTavilyCredits++;
          }
        }
        if (isFailed) {
          byPurpose[entry.purpose].failed++;
          byPurpose[entry.purpose].errors++;
        }
        const grp = ensureMessageGroup(entry);
        if (grp) {
          grp.toolExecutionsCount++;
          grp.tools.push(toView(entry));
        }
        continue;
      }

      apiEntries.push(entry);

      const isVerified = entry.usageStatus === 'VERIFIED';
      const isEstimated = entry.usageStatus === 'ESTIMATED';
      const isUnknown = entry.usageStatus === 'UNKNOWN';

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

      byPurpose[entry.purpose].requests++;
      if (isSucceeded) byPurpose[entry.purpose].succeeded++;
      if (isFailed) {
        byPurpose[entry.purpose].failed++;
        byPurpose[entry.purpose].errors++;
      }
      if (isVerified) {
        byPurpose[entry.purpose].promptTokens += vPrompt;
        byPurpose[entry.purpose].completionTokens += vComp;
        byPurpose[entry.purpose].totalTokens += vTotal;
      } else if (isEstimated) {
        byPurpose[entry.purpose].estimatedTokens += eTotal;
      } else {
        byPurpose[entry.purpose].unknownRequests++;
      }

      const grp = ensureMessageGroup(entry);
      if (grp) {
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
        grp.calls.push(toView(entry));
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

      if (!byProvider[entry.provider]) byProvider[entry.provider] = {};
      if (!byProvider[entry.provider][entry.model]) {
        byProvider[entry.provider][entry.model] = { requests: 0, tokens: 0, estimatedTokens: 0, errors: 0 };
      }
      byProvider[entry.provider][entry.model].requests++;
      byProvider[entry.provider][entry.model].tokens += vTotal;
      byProvider[entry.provider][entry.model].estimatedTokens += eTotal;
      if (isFailed) byProvider[entry.provider][entry.model].errors++;

      const mKey = `${entry.provider}:${entry.model}`;
      let mStats = modelMap.get(mKey);
      if (!mStats) {
        mStats = {
          model: entry.model,
          provider: entry.provider,
          lastMinute: { requests: 0, succeeded: 0, failed: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
          today: { requests: 0, succeeded: 0, failed: 0, rateLimited: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
          total: { requests: 0, succeeded: 0, failed: 0, rateLimited: 0, tokens: 0, estimatedTokens: 0, unknownCalls: 0 },
        };
        modelMap.set(mKey, mStats);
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

      if (entry.timestampMs >= thirtyMinutesAgo) {
        const bIdx = last30Minutes.findIndex(
          (b) => entry.timestampMs >= b.timestampMs && entry.timestampMs < b.timestampMs + 60000
        );
        if (bIdx !== -1) {
          last30Minutes[bIdx].requests++;
          if (isSucceeded) last30Minutes[bIdx].succeeded++;
          if (isFailed) {
            last30Minutes[bIdx].failed++;
            last30Minutes[bIdx].errors++;
          }
          last30Minutes[bIdx].tokens += vTotal;
          last30Minutes[bIdx].estimatedTokens += eTotal;
        }
      }

      const dIdx = last14Days.findIndex(
        (d) => entry.timestampMs >= d.timestampMs && entry.timestampMs < d.timestampMs + 86400 * 1000
      );
      if (dIdx !== -1) {
        last14Days[dIdx].requests++;
        last14Days[dIdx].tokens += vTotal;
        last14Days[dIdx].estimatedTokens += eTotal;
        if (isFailed) last14Days[dIdx].errors++;
      }
    }

    let busiestSecond = { timestampMs: now, requests: 0, tokens: 0 };
    for (const [ts, data] of secondBuckets.entries()) {
      if (data.requests > busiestSecond.requests || (data.requests === busiestSecond.requests && data.tokens > busiestSecond.tokens)) {
        busiestSecond = { timestampMs: ts, requests: data.requests, tokens: data.tokens };
      }
    }

    let busiestMinute = { timestampMs: now, requests: 0, tokens: 0 };
    for (const [ts, data] of minuteBucketsAll.entries()) {
      if (data.requests > busiestMinute.requests || (data.requests === busiestMinute.requests && data.tokens > busiestMinute.tokens)) {
        busiestMinute = { timestampMs: ts, requests: data.requests, tokens: data.tokens };
      }
    }

    const expensiveCandidates = apiEntries
      .filter((e) => e.usageStatus === 'VERIFIED' && e.totalTokens > 0)
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 15)
      .map(toView);

    const recentCalls = apiEntries.slice(-50).reverse().map(toView);
    const failedCalls = apiEntries
      .filter((e) => e.status === 'error' || e.status === 'rate_limited')
      .slice(-50)
      .reverse()
      .map(toView);

    const byModel = Array.from(modelMap.values()).sort((a, b) => b.total.requests - a.total.requests);
    const messageGroups = Array.from(messageGroupMap.values())
      .filter((g) => g.apiCallsCount > 0)
      .sort((a, b) => b.lastCallAtMs - a.lastCallAtMs)
      .slice(0, 40);

    const totalGroupedCalls = messageGroups.reduce((acc, g) => acc + g.apiCallsCount, 0);
    const callsPerMessage =
      messageGroups.length > 0 ? Number((totalGroupedCalls / messageGroups.length).toFixed(2)) : 0;

    return {
      source: 'local' as const,
      serverStartedAtMs: this.startedAtMs,
      serverStartedAt: this.startedAt,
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
      uniqueMessagesCount: messageGroups.length,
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
        tavilyCredits: todayTavilyCredits,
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
      tavilyCreditsThisMonth: totalTavilyCredits,
      totalEntriesRecorded: this.entries.length,
    };
  }
}
