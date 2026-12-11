import {
  AIActivityStatus,
  BrainProfile,
  ChatMessage,
  ChatResponsePayload,
  ProviderHealthStatus,
  ProviderStatus,
  SendMessagePayload,
  VoiceSynthesisRequest,
  WebSearchResultItem,
  validateModelForRole,
  formatCleanProviderError,
} from '../../shared/types';
import { LocalConfigManager } from '../../shared/config/local-config';
import { getModelSelection } from '../../shared/config/model-selection';
import { initVariablesStorage } from './variablesStorage';
import { assembleConversationContext } from '../../ai/brain/context-handler';
import { cleanAndNormalizeResponseContent } from '../../ai/brain/response-cleaner';
import { LocalUsageTracker, LocalUsagePurpose, LocalUsageStatusLabel } from './localUsageTracker';
import { LocalErrorLog } from './localErrorLog';
import { ClientToolsService } from './clientTools.service';
import { ClientSearchDecisionService } from './searchDecision.service';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class LocalGeminiError extends Error {
  public status: number;
  public code: string;
  public provider = 'gemini';
  public model?: string;
  public fallbackUsed?: boolean;
  public usageMetadata?: any;

  constructor(
    message: string,
    status: number,
    code: string,
    model?: string,
    fallbackUsed?: boolean,
    usageMetadata?: any
  ) {
    super(message);
    this.name = 'LocalGeminiError';
    this.status = status;
    this.code = code;
    this.model = model;
    this.fallbackUsed = fallbackUsed;
    this.usageMetadata = usageMetadata;
  }
}

export interface LocalStreamCallbacks {
  onStatusUpdate?: (
    status: AIActivityStatus,
    details?: {
      query?: string;
      sourcesCount?: number;
      sources?: WebSearchResultItem[];
      searchStatus?: 'success' | 'failed' | 'missing_key' | 'unneeded' | 'no_results';
      searchTrigger?: 'manual' | 'automatic' | 'none';
      provider?: string;
      model?: string;
      fallbackUsed?: boolean;
      error?: string;
    }
  ) => void;
  onChunk?: (chunk: string) => void;
  onComplete?: (response: ChatResponsePayload) => void;
}

const VOICE_MAP: Record<string, string> = {
  aura: 'Aoede',
  'aura-jexa-serene': 'Aoede',
  atlas: 'Fenrir',
  lyra: 'Kore',
  puck: 'Puck',
  charon: 'Charon',
};

const RETIRED_GEMINI_MODELS = new Set([
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
]);

function isGemini4Model(modelName: string): boolean {
  return /^gemini-4(?:-|$)/i.test((modelName || '').trim());
}

function isTransientLocalFailure(err: any): boolean {
  if (!err) return false;
  if (err.code === 'AUTHENTICATION_ERROR' || err.code === 'MISSING_CREDENTIALS' || err.status === 401 || err.status === 403) {
    return false;
  }
  return (
    err.status === 503 ||
    err.status === 429 ||
    err.code === 'PROVIDER_UNAVAILABLE' ||
    (err.code === 'QUOTA_EXHAUSTED' && !/current quota/i.test(err.message || ''))
  );
}

function buildLocalFallbackOrder(
  primaryModel: string,
  backupModel: string,
  backupEnabled: boolean
): string[] {
  const ordered: string[] = [primaryModel];
  if (!backupEnabled) {
    return ordered;
  }
  const cleanBackup = (backupModel || '').trim();
  if (cleanBackup && cleanBackup !== primaryModel) {
    const check = validateModelForRole(cleanBackup, 'backup');
    if (check.valid) {
      ordered.push(check.cleaned);
    }
  }
  return ordered;
}

function resolveSavedChatModel(requested?: string, cfgTextModel?: string): string {
  const selection = getModelSelection();
  const candidates = [
    requested,
    selection.primaryChatModel,
    cfgTextModel ?? LocalConfigManager.getGeminiConfig().textModel,
  ];
  for (const c of candidates) {
    const trimmed = (c || '').trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

function resolveSavedBackupModel(requested?: string, cfgBackupModel?: string): string {
  const selection = getModelSelection();
  const candidates = [
    requested,
    selection.backupChatModel,
    cfgBackupModel ?? LocalConfigManager.getGeminiConfig().backupModel,
  ];
  for (const c of candidates) {
    const trimmed = (c || '').trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

function resolveSavedVoiceModel(requested?: string, cfgVoiceModel?: string): string {
  const selection = getModelSelection();
  const candidates = [
    requested,
    selection.voiceTtsModel,
    cfgVoiceModel ?? LocalConfigManager.getGeminiConfig().voiceModel,
  ];
  for (const c of candidates) {
    const trimmed = (c || '').trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

function resolveSavedLiveModel(requested?: string, cfgLiveModel?: string): string {
  const selection = getModelSelection();
  const candidates = [
    requested,
    selection.liveVoiceModel,
    cfgLiveModel ?? LocalConfigManager.getGeminiConfig().liveModel,
  ];
  for (const c of candidates) {
    const trimmed = (c || '').trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

function resolveSavedVoiceName(requested?: string): string {
  const selection = getModelSelection();
  return (
    (requested || '').trim() ||
    selection.voicePersona ||
    LocalConfigManager.getGeminiConfig().voiceName ||
    'aura'
  );
}

type GeminiContentPart =
  | { text: string; thought?: boolean }
  | { functionCall: { name: string; args?: Record<string, any> } }
  | { functionResponse: { name: string; response: { name: string; content: any } } };

interface GeminiContentMessage {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

function isSimpleGreetingOrMath(text: string): boolean {
  const clean = (text || '').trim().toLowerCase();
  if (!clean) return true;
  if (/^(hi|hello|hey|yo|howdy|good\s+(morning|afternoon|evening)|how\s+are\s+you|sup|jexa|hey\s+jexa)\b[!.?]*$/i.test(clean)) {
    return true;
  }
  if (/^\d+\s*[\+\-\*\/]\s*\d+[?]*$/.test(clean)) {
    return true;
  }
  return false;
}

function prepareSharedLocalPrompt(
  payload: SendMessagePayload,
  includeTools = false,
  availableTools: string[] = []
): {
  systemInstruction: string;
  contents: GeminiContentMessage[];
  hasNoEmojiPreference?: boolean;
} {
  const assembled = assembleConversationContext({
    personality: (payload.personaId as any) || 'empathetic_companion',
    history: Array.isArray(payload.history) ? payload.history : [],
    currentMessage: payload.message,
    userContext: payload.userContext,
    isVoiceMode: Boolean(payload.isVoiceMode),
    isStandaloneOnDevice: true,
    includeTools,
    availableTools: availableTools.map((name) => ({ name })),
  });

  const contents: GeminiContentMessage[] = [];
  for (const m of assembled.formattedMessages) {
    if (m.role === 'user' || m.role === 'assistant') {
      contents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      });
    }
  }

  while (contents.length > 0 && contents[0].role === 'model') {
    contents.shift();
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: (payload.message || '').trim() }] });
  }

  return {
    systemInstruction: assembled.systemPrompt,
    contents,
    hasNoEmojiPreference: assembled.hasNoEmojiPreference,
  };
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function pcmToWavBlob(pcmChunks: Uint8Array[], sampleRate = 24000, numChannels = 1, bitsPerSample = 16): Blob {
  const dataSize = pcmChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const out = new Uint8Array(buffer);
  let offset = 44;
  for (const chunk of pcmChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function mapHttpFailure(status: number, rawBody: string, model: string, fallbackUsed = false): LocalGeminiError {
  let errObj: any = null;
  try {
    errObj = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    errObj = null;
  }
  const msg = errObj?.error?.message || errObj?.message || `Gemini returned HTTP ${status}`;
  const formatted = formatCleanProviderError({
    status,
    statusCode: status,
    message: msg,
    code: errObj?.error?.status,
    provider: 'gemini',
    model,
  });
  return new LocalGeminiError(
    formatted.cleanMessage,
    formatted.statusCode,
    formatted.code,
    model,
    fallbackUsed,
    errObj?.usageMetadata || errObj?.error?.usageMetadata
  );
}

function parseLocalUsageMetadata(
  usage: any,
  systemInstruction: string,
  contents: GeminiContentMessage[],
  responseText: string
): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: 'VERIFIED' | 'ESTIMATED';
  estimationMethod?: string;
} {
  const hasPrompt = typeof usage?.promptTokenCount === 'number' && Number.isFinite(usage.promptTokenCount);
  const hasCandidates =
    typeof usage?.candidatesTokenCount === 'number' && Number.isFinite(usage.candidatesTokenCount);
  const hasTotal = typeof usage?.totalTokenCount === 'number' && Number.isFinite(usage.totalTokenCount);

  if (hasPrompt && (hasCandidates || hasTotal)) {
    const promptTokens = Math.max(0, Math.round(usage.promptTokenCount));
    const completionTokens = hasCandidates
      ? Math.max(0, Math.round(usage.candidatesTokenCount))
      : Math.max(0, Math.round(usage.totalTokenCount) - promptTokens);
    const totalTokens = hasTotal ? Math.max(0, Math.round(usage.totalTokenCount)) : promptTokens + completionTokens;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      isEstimated: false,
      usageStatus: 'VERIFIED',
    };
  }

  const promptChars = (systemInstruction?.length || 0) + JSON.stringify(contents).length;
  const promptTokens = hasPrompt ? Math.max(0, Math.round(usage.promptTokenCount)) : Math.max(1, Math.ceil(promptChars / 4));
  const completionTokens = hasCandidates
    ? Math.max(0, Math.round(usage.candidatesTokenCount))
    : responseText.length > 0
    ? Math.ceil(responseText.length / 4)
    : 0;
  const totalTokens = hasTotal ? Math.max(0, Math.round(usage.totalTokenCount)) : promptTokens + completionTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    isEstimated: true,
    usageStatus: 'ESTIMATED',
    estimationMethod: 'chars_div_4',
  };
}

function parseLocalFailedUsage(usage: any): {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  usageStatus: 'VERIFIED' | 'UNKNOWN';
  isEstimated: boolean;
} {
  const hasPrompt = typeof usage?.promptTokenCount === 'number' && Number.isFinite(usage.promptTokenCount);
  const hasCandidates =
    typeof usage?.candidatesTokenCount === 'number' && Number.isFinite(usage.candidatesTokenCount);
  const hasTotal = typeof usage?.totalTokenCount === 'number' && Number.isFinite(usage.totalTokenCount);

  if (hasPrompt && (hasCandidates || hasTotal)) {
    const promptTokens = Math.max(0, Math.round(usage.promptTokenCount));
    const completionTokens = hasCandidates
      ? Math.max(0, Math.round(usage.candidatesTokenCount))
      : Math.max(0, Math.round(usage.totalTokenCount) - promptTokens);
    const totalTokens = hasTotal ? Math.max(0, Math.round(usage.totalTokenCount)) : promptTokens + completionTokens;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      usageStatus: 'VERIFIED',
      isEstimated: false,
    };
  }

  return { usageStatus: 'UNKNOWN', isEstimated: false };
}

function extractCandidateParts(json: any): {
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, any> }>;
  rawParts: any[];
} {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return { text: '', functionCalls: [], rawParts: [] };
  }
  const text = parts
    .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
    .map((p: any) => p.text)
    .join('');

  const functionCalls = parts
    .filter((p: any) => Boolean(p?.functionCall?.name))
    .map((p: any) => ({
      name: String(p.functionCall.name),
      args: (p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {}) as Record<string, any>,
    }));

  return { text, functionCalls, rawParts: parts };
}

interface LocalGenerateResult {
  content: string;
  functionCalls: Array<{ name: string; args: Record<string, any> }>;
  rawModelParts: any[];
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: LocalUsageStatusLabel;
  estimationMethod?: string;
}

async function generateOnce(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: GeminiContentMessage[];
  temperature: number;
  maxOutputTokens: number;
  tools?: Array<{ functionDeclarations: any[] }>;
  purpose?: LocalUsagePurpose;
  messageId?: string;
  isFailover?: boolean;
  failoverFromModel?: string;
  baseAttempt?: number;
}): Promise<LocalGenerateResult> {
  const generationConfig: Record<string, any> = {
    maxOutputTokens: params.maxOutputTokens,
  };
  if (!isGemini4Model(params.model)) {
    generationConfig.temperature = params.temperature;
  }

  const baseAttempt = params.baseAttempt ?? 1;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    const attemptStart = Date.now();
    const effectiveAttempt = baseAttempt + attempt - 1;
    const isRetry = Boolean(params.isFailover) || attempt > 1;

    const requestBody: Record<string, any> = {
      systemInstruction: { parts: [{ text: params.systemInstruction }] },
      contents: params.contents,
      generationConfig,
    };
    if (params.tools && params.tools.length > 0) {
      requestBody.tools = params.tools;
    }

    try {
      const res = await fetch(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(params.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': params.apiKey,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        }
      );

      const rawText = await res.text();
      if (!res.ok) {
        throw mapHttpFailure(res.status, rawText, params.model);
      }

      const json = rawText ? JSON.parse(rawText) : {};
      const extracted = extractCandidateParts(json);
      const parsedUsage = parseLocalUsageMetadata(
        json?.usageMetadata,
        params.systemInstruction,
        params.contents,
        extracted.text
      );

      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: params.model,
        purpose: params.purpose || 'chat',
        promptTokens: parsedUsage.promptTokens,
        completionTokens: parsedUsage.completionTokens,
        totalTokens: parsedUsage.totalTokens,
        isEstimated: parsedUsage.isEstimated,
        usageStatus: parsedUsage.usageStatus,
        estimationMethod: parsedUsage.estimationMethod,
        durationMs: Date.now() - attemptStart,
        status: 'ok',
        messageId: params.messageId,
        attemptNumber: effectiveAttempt,
        isRetry,
        isFailover: Boolean(params.isFailover),
        failoverFromModel: params.failoverFromModel,
      });

      return {
        content: extracted.text,
        functionCalls: extracted.functionCalls,
        rawModelParts: extracted.rawParts,
        ...parsedUsage,
      };
    } catch (err: any) {
      const mapped =
        err instanceof LocalGeminiError
          ? err
          : err?.name === 'AbortError'
          ? new LocalGeminiError('Gemini request timed out after 35 seconds.', 504, 'PROVIDER_TIMEOUT', params.model)
          : new LocalGeminiError(
              err?.message || 'Unable to reach Google Gemini API. Check your internet connection.',
              0,
              'NETWORK_FAILURE',
              params.model
            );

      const failedUsage = parseLocalFailedUsage(mapped.usageMetadata);
      const isRl = mapped.status === 429 || mapped.code === 'QUOTA_EXHAUSTED';
      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: params.model,
        purpose: params.purpose || 'chat',
        promptTokens: failedUsage.promptTokens,
        completionTokens: failedUsage.completionTokens,
        totalTokens: failedUsage.totalTokens,
        isEstimated: failedUsage.isEstimated,
        usageStatus: failedUsage.usageStatus,
        durationMs: Date.now() - attemptStart,
        status: isRl ? 'rate_limited' : 'error',
        messageId: params.messageId,
        attemptNumber: effectiveAttempt,
        isRetry,
        isFailover: Boolean(params.isFailover),
        failoverFromModel: params.failoverFromModel,
        errorStatusCode: mapped.status,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      });
      LocalErrorLog.record({
        source: 'gemini_chat',
        code: mapped.code,
        model: params.model,
        statusCode: mapped.status,
        message: mapped.message,
      });

      if (attempt < 2 && isTransientLocalFailure(mapped)) {
        await new Promise((r) => setTimeout(r, 400 + Math.floor(Math.random() * 150)));
        continue;
      }
      throw mapped;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new LocalGeminiError('Gemini request failed.', 500, 'PROVIDER_ERROR', params.model);
}

async function streamOnce(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: GeminiContentMessage[];
  temperature: number;
  maxOutputTokens: number;
  tools?: Array<{ functionDeclarations: any[] }>;
  onChunk?: (chunk: string) => void;
  purpose?: LocalUsagePurpose;
  messageId?: string;
  isFailover?: boolean;
  failoverFromModel?: string;
  baseAttempt?: number;
}): Promise<LocalGenerateResult> {
  const generationConfig: Record<string, any> = {
    maxOutputTokens: params.maxOutputTokens,
  };
  if (!isGemini4Model(params.model)) {
    generationConfig.temperature = params.temperature;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  const streamStart = Date.now();
  let effectiveAttempt = params.baseAttempt ?? 1;
  let recordedStreamAttempt = false;

  const requestBody: Record<string, any> = {
    systemInstruction: { parts: [{ text: params.systemInstruction }] },
    contents: params.contents,
    generationConfig,
  };
  if (params.tools && params.tools.length > 0) {
    requestBody.tools = params.tools;
  }

  try {
    let res: Response | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const attemptStart = Date.now();
      effectiveAttempt = (params.baseAttempt ?? 1) + attempt - 1;
      const isRetry = Boolean(params.isFailover) || attempt > 1;
      res = await fetch(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(params.model)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            'x-goog-api-key': params.apiKey,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        }
      );

      if (res.ok) {
        break;
      }

      if (attempt < 2 && (res.status === 503 || res.status === 429)) {
        const rawErrAttempt = await res.text().catch(() => '');
        const mappedAttempt = mapHttpFailure(res.status, rawErrAttempt, params.model);
        const failedUsage = parseLocalFailedUsage(mappedAttempt.usageMetadata);
        LocalUsageTracker.recordAICall({
          provider: 'gemini',
          model: params.model,
          purpose: params.purpose || 'chat',
          promptTokens: failedUsage.promptTokens,
          completionTokens: failedUsage.completionTokens,
          totalTokens: failedUsage.totalTokens,
          isEstimated: failedUsage.isEstimated,
          usageStatus: failedUsage.usageStatus,
          durationMs: Date.now() - attemptStart,
          status: res.status === 429 ? 'rate_limited' : 'error',
          messageId: params.messageId,
          attemptNumber: effectiveAttempt,
          isRetry,
          isFailover: Boolean(params.isFailover),
          failoverFromModel: params.failoverFromModel,
          errorStatusCode: mappedAttempt.status,
          errorCode: mappedAttempt.code,
          errorMessage: mappedAttempt.message,
        });
        await new Promise((r) => setTimeout(r, 400 + Math.floor(Math.random() * 150)));
        continue;
      }
      break;
    }

    if (!res || !res.ok || !res.body) {
      const rawErr = res ? await res.text().catch(() => '') : '';
      throw mapHttpFailure(res?.status || 0, rawErr, params.model);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let fullText = '';
    let usage: any = null;
    const collectedFunctionCalls: Array<{ name: string; args: Record<string, any> }> = [];
    const collectedRawParts: any[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';

      for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;

          try {
            const parsed = JSON.parse(jsonStr);
            if (parsed?.usageMetadata) {
              usage = parsed.usageMetadata;
            }
            const extracted = extractCandidateParts(parsed);
            if (extracted.rawParts.length > 0) {
              collectedRawParts.push(...extracted.rawParts);
            }
            if (extracted.functionCalls.length > 0) {
              collectedFunctionCalls.push(...extracted.functionCalls);
            }
            if (extracted.text) {
              fullText += extracted.text;
              params.onChunk?.(extracted.text);
            }
          } catch {
            // Skip malformed SSE event
          }
        }
      }
    }

    const parsedUsage = parseLocalUsageMetadata(usage, params.systemInstruction, params.contents, fullText);
    recordedStreamAttempt = true;

    LocalUsageTracker.recordAICall({
      provider: 'gemini',
      model: params.model,
      purpose: params.purpose || 'chat',
      promptTokens: parsedUsage.promptTokens,
      completionTokens: parsedUsage.completionTokens,
      totalTokens: parsedUsage.totalTokens,
      isEstimated: parsedUsage.isEstimated,
      usageStatus: parsedUsage.usageStatus,
      estimationMethod: parsedUsage.estimationMethod,
      durationMs: Date.now() - streamStart,
      status: 'ok',
      messageId: params.messageId,
      attemptNumber: effectiveAttempt,
      isRetry: Boolean(params.isFailover) || effectiveAttempt > (params.baseAttempt ?? 1),
      isFailover: Boolean(params.isFailover),
      failoverFromModel: params.failoverFromModel,
    });

    return {
      content: fullText,
      functionCalls: collectedFunctionCalls,
      rawModelParts: collectedRawParts,
      ...parsedUsage,
    };
  } catch (err: any) {
    const mapped =
      err instanceof LocalGeminiError
        ? err
        : err?.name === 'AbortError'
        ? new LocalGeminiError('Gemini stream timed out.', 504, 'PROVIDER_TIMEOUT', params.model)
        : new LocalGeminiError(
            err?.message || 'Unable to reach Google Gemini API. Check your internet connection.',
            0,
            'NETWORK_FAILURE',
            params.model
          );

    if (!recordedStreamAttempt) {
      const failedUsage = parseLocalFailedUsage(mapped.usageMetadata);
      const isRl = mapped.status === 429 || mapped.code === 'QUOTA_EXHAUSTED';
      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: params.model,
        purpose: params.purpose || 'chat',
        promptTokens: failedUsage.promptTokens,
        completionTokens: failedUsage.completionTokens,
        totalTokens: failedUsage.totalTokens,
        isEstimated: failedUsage.isEstimated,
        usageStatus: failedUsage.usageStatus,
        durationMs: Date.now() - streamStart,
        status: isRl ? 'rate_limited' : 'error',
        messageId: params.messageId,
        attemptNumber: effectiveAttempt,
        isRetry: Boolean(params.isFailover) || effectiveAttempt > (params.baseAttempt ?? 1),
        isFailover: Boolean(params.isFailover),
        failoverFromModel: params.failoverFromModel,
        errorStatusCode: mapped.status,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      });
      LocalErrorLog.record({
        source: 'gemini_stream',
        code: mapped.code,
        model: params.model,
        statusCode: mapped.status,
        message: mapped.message,
      });
    }
    throw mapped;
  } finally {
    clearTimeout(timer);
  }
}

function buildLocalToolFallbackAnswer(
  executedTools: Array<{ name: string; data: any }>,
  sources: WebSearchResultItem[],
  searchQuery: string
): string {
  const parts: string[] = [];
  if (sources.length > 0) {
    const formatted = sources
      .slice(0, 5)
      .map((s, i) => `${i + 1}. [**${s.title}**](${s.url})\n   ${(s.content || '').slice(0, 220)}`)
      .join('\n\n');
    parts.push(`### Web Results${searchQuery ? ` for "${searchQuery}"` : ''}\n\n${formatted}`);
  }
  for (const t of executedTools) {
    if (t.name !== 'web_search' && t.data) {
      try {
        parts.push(`### ${t.name}\n\`\`\`json\n${JSON.stringify(t.data, null, 2).slice(0, 1200)}\n\`\`\``);
      } catch {
        // ignore
      }
    }
  }
  return parts.join('\n\n');
}

function getToolStatusLabel(toolName: string): AIActivityStatus {
  if (toolName === 'web_search') return 'Searching the web…';
  if (toolName === 'open_link') return 'Opening page…';
  if (toolName === 'system_check') return 'Checking servers…';
  if (toolName === 'recent_errors') return 'Reading error logs…';
  if (toolName === 'list_source_files' || toolName === 'read_source_file') return 'Reading source code…';
  if (toolName === 'search_code') return 'Searching code…';
  return 'Selecting tool...';
}

export const LocalGeminiService = {
  getLocalBrainProfile(): { profile: BrainProfile; providerStatus: ProviderStatus } {
    const cfg = LocalConfigManager.getGeminiConfig();
    const selection = getModelSelection();
    const textModel = resolveSavedChatModel(undefined, cfg.textModel);
    const backupModel = resolveSavedBackupModel(undefined, cfg.backupModel);
    const voiceModel = resolveSavedVoiceModel(undefined, cfg.voiceModel);
    const liveModel = resolveSavedLiveModel(undefined, cfg.liveModel);
    const voiceId = resolveSavedVoiceName();
    const hasKey = Boolean(cfg.apiKey);

    const providerStatus = this.getLocalProviderStatus();

    const profile: BrainProfile = {
      id: 'local-device-brain',
      name: 'JEXA',
      tagline: 'Personal AI Assistant',
      creator: 'JOHNEY TEC',
      version: '1.0',
      activePersonality: 'empathetic_companion',
      selectedTextProvider: 'gemini',
      selectedTextModel: textModel,
      selectedBackupModel: backupModel,
      backupEnabled: cfg.backupEnabled,
      selectedVoiceProvider: 'gemini',
      selectedVoiceModel: voiceModel,
      selectedLiveModel: liveModel,
      modelSelectionUpdatedAt: selection.updatedAt,
      theme: 'dark',
      traits: ['warm', 'thoughtful', 'clear', 'honest'],
      toneParameters: {
        warmth: 0.85,
        humor: 0.4,
        conciseness: 0.7,
        curiosity: 0.8,
      },
      voiceSettings: {
        voiceId,
        speed: 1.0,
        pitch: 1.0,
        autoSpeak: false,
      },
    };

    if (!hasKey) {
      providerStatus.textProvider.lastError = 'Add GEMINI_API_KEY in Variables to chat on-device.';
      providerStatus.voiceProvider.lastError = 'Add GEMINI_API_KEY in Variables to use voice.';
    }

    return { profile, providerStatus };
  },

  getLocalProviderStatus(): ProviderStatus {
    const cfg = LocalConfigManager.getGeminiConfig();
    const textModel = resolveSavedChatModel(undefined, cfg.textModel);
    const backupModel = resolveSavedBackupModel(undefined, cfg.backupModel);
    const voiceModel = resolveSavedVoiceModel(undefined, cfg.voiceModel);
    const liveModel = resolveSavedLiveModel(undefined, cfg.liveModel);
    const hasTextKey = Boolean(cfg.apiKey);
    const hasVoiceKey = Boolean(cfg.voiceApiKey);
    const hasTextModel = validateModelForRole(textModel, 'chat').valid;
    const hasVoiceModel = validateModelForRole(voiceModel, 'tts').valid;

    const textHealth: ProviderHealthStatus =
      hasTextKey && hasTextModel ? 'CONNECTED' : 'NOT_CONFIGURED';
    const voiceHealth: ProviderHealthStatus =
      hasVoiceKey && hasVoiceModel ? 'READY' : 'NOT_CONFIGURED';

    return {
      textProvider: {
        type: 'gemini',
        isConfigured: hasTextKey && hasTextModel,
        hasApiKey: hasTextKey,
        model: textModel,
        backupModel,
        backupEnabled: cfg.backupEnabled,
        status: textHealth,
        description: !hasTextKey
          ? 'GEMINI_API_KEY missing in Variables'
          : !hasTextModel
          ? 'Primary chat model not selected'
          : 'Google Gemini direct on-device execution',
      },
      voiceProvider: {
        type: 'gemini',
        isConfigured: hasVoiceKey && hasVoiceModel,
        hasApiKey: hasVoiceKey,
        model: voiceModel,
        liveModel,
        voiceId: 'Aoede / Fenrir / Kore',
        status: voiceHealth,
        description: !hasVoiceKey
          ? 'GEMINI_API_KEY missing in Variables'
          : !hasVoiceModel
          ? 'Voice TTS model not selected'
          : 'Gemini Neural Voice direct on-device',
      },
      availableTextProviders: [
        {
          type: 'gemini',
          name: 'Google Gemini (On-Device)',
          isConfigured: hasTextKey && hasTextModel,
          model: textModel,
          description: 'Direct Google Gemini API using your local Variables key',
          status: textHealth,
        },
      ],
      availableVoiceProviders: [
        {
          type: 'gemini',
          name: 'Gemini Voice TTS (On-Device)',
          isConfigured: hasVoiceKey && hasVoiceModel,
          model: voiceModel,
          voiceId: 'Aoede (Aura) / Fenrir (Atlas) / Kore (Lyra)',
          description: 'Direct Gemini Neural TTS using your local Variables key',
          status: voiceHealth,
        },
      ],
      database: {
        type: 'indexeddb',
        isConfigured: true,
        status: 'connected',
      },
      isProductionReady: hasTextKey && hasTextModel && hasVoiceKey && hasVoiceModel,
    };
  },

  async _runLocalChatPipeline(
    payload: SendMessagePayload,
    streamMode: boolean,
    callbacks?: LocalStreamCallbacks
  ): Promise<ChatResponsePayload> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    const primaryCandidate = resolveSavedChatModel(payload.textModel, cfg.textModel);
    const primaryCheck = validateModelForRole(primaryCandidate, 'chat');
    if (!primaryCheck.valid) {
      throw new LocalGeminiError(
        primaryCheck.error || 'Choose a primary Gemini chat model in Settings.',
        400,
        primaryCheck.code || 'MODEL_NOT_SELECTED',
        primaryCandidate || undefined
      );
    }

    if (!cfg.apiKey) {
      throw new LocalGeminiError(
        'GEMINI_API_KEY is not configured. Open Variables in the sidebar to add your GEMINI_API_KEY.',
        503,
        'MISSING_CREDENTIALS'
      );
    }

    const primaryModel = primaryCheck.cleaned;
    const backupEnabled =
      payload.backupEnabled !== undefined ? Boolean(payload.backupEnabled) : cfg.backupEnabled;
    const backupModel = resolveSavedBackupModel(payload.backupModel, cfg.backupModel);
    if (backupEnabled && backupModel) {
      const backupCheck = validateModelForRole(backupModel, 'backup');
      if (!backupCheck.valid) {
        throw new LocalGeminiError(
          backupCheck.error || 'Invalid backup Gemini model.',
          400,
          backupCheck.code || 'INVALID_MODEL_TYPE',
          backupModel
        );
      }
    }

    const startedAt = Date.now();
    const userMessageId =
      payload.messageId?.trim() || `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    if (streamMode) {
      callbacks?.onStatusUpdate?.('Thinking...', {
        provider: 'gemini',
        model: primaryModel,
        fallbackUsed: false,
      });
    }

    // 1. Evaluate client search decision & execute Tavily pre-search if needed
    const recentDialogue = Array.isArray(payload.history)
      ? payload.history
          .slice(-4)
          .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 160)}`)
          .join('\n')
      : undefined;

    const searchDecision = ClientSearchDecisionService.evaluate(
      payload.message,
      payload.userContext,
      recentDialogue
    );

    let searchResults: WebSearchResultItem[] = [];
    let searchPerformed = false;
    let searchStatus: 'success' | 'failed' | 'missing_key' | 'unneeded' | 'no_results' = 'unneeded';
    let searchError: string | undefined;
    let searchQuery = '';
    const searchTrigger: 'manual' | 'automatic' | 'none' = searchDecision.isManual
      ? 'manual'
      : searchDecision.shouldSearch
      ? 'automatic'
      : 'none';

    const executedTools: Array<{ name: string; data: any }> = [];
    let injectedContextPrefix = '';

    if (searchDecision.shouldSearch) {
      const webSearchEnabled = await ClientToolsService.isToolEnabledAndAvailable('web_search');
      const openLinkEnabled = await ClientToolsService.isToolEnabledAndAvailable('open_link');
      const hasTavilyKey = Boolean((LocalConfigManager.get('TAVILY_API_KEY') || '').trim());

      searchQuery = searchDecision.query;
      searchPerformed = true;

      if (!hasTavilyKey) {
        searchStatus = 'missing_key';
        searchError =
          'TAVILY_API_KEY is not configured in Variables. Live web search is disabled until added.';
        injectedContextPrefix =
          `[System notice: Live web search was requested for "${searchQuery}", but TAVILY_API_KEY is not configured in Variables. Be honest that you cannot browse the live web right now without fabricating live facts.]\n\n`;
        callbacks?.onStatusUpdate?.('Search failed — retry available', {
          query: searchQuery,
          error: searchError,
          searchStatus: 'missing_key',
          searchTrigger,
        });
      } else if (searchDecision.urlsToInspect && searchDecision.urlsToInspect.length > 0 && openLinkEnabled) {
        callbacks?.onStatusUpdate?.('Opening page…', {
          query: searchDecision.urlsToInspect[0],
          searchTrigger,
        });
        const inspected: string[] = [];
        for (const url of searchDecision.urlsToInspect.slice(0, 2)) {
          const linkRes = await ClientToolsService.executeTool('open_link', { url }, userMessageId);
          if (linkRes.success && linkRes.data?.text) {
            executedTools.push({ name: 'open_link', data: linkRes.data });
            inspected.push(`[URL: ${linkRes.data.url}]\n${linkRes.data.text}`);
            searchResults.push({
              title: linkRes.data.title || linkRes.data.domain || url,
              url: linkRes.data.url || url,
              content: String(linkRes.data.text).slice(0, 320),
              domain: linkRes.data.domain,
              isAccessible: true,
            });
          }
        }
        if (inspected.length > 0) {
          searchStatus = 'success';
          injectedContextPrefix = `[Extracted Web Page Content]\n${inspected.join('\n\n')}\n\n`;
          callbacks?.onStatusUpdate?.('Reading sources...', {
            query: searchQuery,
            sourcesCount: searchResults.length,
            sources: searchResults,
            searchStatus: 'success',
            searchTrigger,
          });
        } else {
          searchStatus = 'failed';
          searchError = 'Could not extract readable content from the URL.';
        }
      } else if (webSearchEnabled) {
        callbacks?.onStatusUpdate?.('Searching the web…', {
          query: searchQuery,
          searchTrigger,
        });
        const wsRes = await ClientToolsService.executeTool(
          'web_search',
          { query: searchQuery, maxResults: 5 },
          userMessageId
        );
        if (wsRes.success && wsRes.sources && wsRes.sources.length > 0) {
          searchResults = wsRes.sources;
          searchStatus = 'success';
          executedTools.push({ name: 'web_search', data: wsRes.data });
          const snippetBlock = searchResults
            .slice(0, 5)
            .map(
              (s, idx) =>
                `[${idx + 1}] ${s.title} (${s.url})${s.publishedDate ? ` [${s.publishedDate}]` : ''}\n${s.content.slice(0, 420)}`
            )
            .join('\n\n');
          injectedContextPrefix = `[Live Web Search Results for "${searchQuery}"]\n${snippetBlock}\n\nCite relevant URLs cleanly in your answer.\n\n`;
          callbacks?.onStatusUpdate?.('Reading sources...', {
            query: searchQuery,
            sourcesCount: searchResults.length,
            sources: searchResults,
            searchStatus: 'success',
            searchTrigger,
          });
        } else if (wsRes.success) {
          searchStatus = 'no_results';
          injectedContextPrefix = `[Live Web Search for "${searchQuery}" returned 0 results. Answer carefully and note that no live web matches were found.]\n\n`;
        } else {
          searchStatus = 'failed';
          searchError = wsRes.error || 'Web search failed.';
          callbacks?.onStatusUpdate?.('Search failed — retry available', {
            query: searchQuery,
            error: searchError,
            searchStatus: 'failed',
            searchTrigger,
          });
        }
      }
    }

    // 2. Prepare prompt & compact tool declarations (omit tool schemas on trivial greetings/math)
    const skipToolsForTurn = isSimpleGreetingOrMath(payload.message);
    const { declarations, toolNames } = skipToolsForTurn
      ? { declarations: [], toolNames: [] }
      : await ClientToolsService.getEnabledGeminiDeclarations();

    const { systemInstruction, contents, hasNoEmojiPreference } = prepareSharedLocalPrompt(
      payload,
      declarations.length > 0,
      toolNames
    );

    if (injectedContextPrefix && contents.length > 0) {
      const lastUserIdx = contents.length - 1;
      const existingText =
        (contents[lastUserIdx].parts[0] as { text?: string })?.text || payload.message;
      contents[lastUserIdx] = {
        role: 'user',
        parts: [{ text: `${injectedContextPrefix}User message:\n${existingText}` }],
      };
    }

    const toolsPayload =
      declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;

    const candidates = buildLocalFallbackOrder(primaryModel, backupModel, backupEnabled);
    let usedModel = primaryModel;
    let fallbackUsed = false;
    let streamedAnyChunk = false;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let anyEstimated = false;
    let finalContent = '';

    const activeContents: GeminiContentMessage[] = [...contents];
    const MAX_TOOL_ROUNDS = 3;
    let round = 0;
    let lastError: any = null;
    let pipelineSucceeded = false;

    while (round <= MAX_TOOL_ROUNDS) {
      let roundResult: LocalGenerateResult | null = null;
      const isFinalRound = round === MAX_TOOL_ROUNDS;
      const activeTools = isFinalRound ? undefined : toolsPayload;
      const callPurpose: LocalUsagePurpose = round > 0 ? 'tool_round' : 'chat';

      for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        const isFailover = i > 0;
        if (isFailover) {
          fallbackUsed = true;
          if (streamMode) {
            callbacks?.onStatusUpdate?.('Retrying…', {
              provider: 'gemini',
              model,
              fallbackUsed: true,
            });
          }
        }

        try {
          roundResult = streamMode
            ? await streamOnce({
                apiKey: cfg.apiKey,
                model,
                systemInstruction,
                contents: activeContents,
                temperature: cfg.temperature,
                maxOutputTokens: cfg.maxTokens,
                tools: activeTools,
                onChunk: (chunk) => {
                  if (chunk) streamedAnyChunk = true;
                  callbacks?.onChunk?.(chunk);
                },
                purpose: callPurpose,
                messageId: userMessageId,
                isFailover,
                failoverFromModel: isFailover ? candidates[i - 1] : undefined,
                baseAttempt: i + 1,
              })
            : await generateOnce({
                apiKey: cfg.apiKey,
                model,
                systemInstruction,
                contents: activeContents,
                temperature: cfg.temperature,
                maxOutputTokens: cfg.maxTokens,
                tools: activeTools,
                purpose: callPurpose,
                messageId: userMessageId,
                isFailover,
                failoverFromModel: isFailover ? candidates[i - 1] : undefined,
                baseAttempt: i + 1,
              });
          usedModel = model;
          break;
        } catch (err: any) {
          lastError = err;
          if (
            streamedAnyChunk ||
            err?.code === 'AUTHENTICATION_ERROR' ||
            err?.code === 'MISSING_CREDENTIALS' ||
            err?.status === 401 ||
            err?.status === 403
          ) {
            throw err;
          }
        }
      }

      if (!roundResult) {
        if (lastError && typeof lastError === 'object') {
          lastError.fallbackUsed = fallbackUsed;
        }
        throw lastError;
      }

      totalPromptTokens += roundResult.promptTokens;
      totalCompletionTokens += roundResult.completionTokens;
      if (roundResult.isEstimated) anyEstimated = true;

      if (roundResult.functionCalls.length > 0 && !isFinalRound) {
        // Record the model's functionCall turn
        activeContents.push({
          role: 'model',
          parts:
            roundResult.rawModelParts.length > 0
              ? roundResult.rawModelParts
              : roundResult.functionCalls.map((fc) => ({
                  functionCall: { name: fc.name, args: fc.args },
                })),
        });

        // Execute every requested local tool
        const responseParts: GeminiContentPart[] = [];
        for (const fc of roundResult.functionCalls) {
          callbacks?.onStatusUpdate?.(getToolStatusLabel(fc.name), {
            query: typeof fc.args?.query === 'string' ? fc.args.query : undefined,
            provider: 'gemini',
            model: usedModel,
          });

          const toolRes = await ClientToolsService.executeTool(fc.name, fc.args, userMessageId);
          executedTools.push({ name: fc.name, data: toolRes.data });

          if (toolRes.sources && toolRes.sources.length > 0) {
            searchResults = [...searchResults, ...toolRes.sources];
            searchPerformed = true;
            searchStatus = 'success';
            if (!searchQuery && typeof fc.args?.query === 'string') {
              searchQuery = fc.args.query;
            }
            callbacks?.onStatusUpdate?.('Reading sources...', {
              query: searchQuery,
              sourcesCount: searchResults.length,
              sources: searchResults,
              searchStatus: 'success',
              searchTrigger: searchTrigger === 'none' ? 'automatic' : searchTrigger,
            });
          }

          responseParts.push({
            functionResponse: {
              name: fc.name,
              response: {
                name: fc.name,
                content: toolRes.success
                  ? toolRes.data ?? { ok: true }
                  : { error: toolRes.error || 'Tool execution failed' },
              },
            },
          });
        }

        activeContents.push({
          role: 'user',
          parts: responseParts,
        });

        round += 1;
        continue;
      }

      finalContent = roundResult.content;
      pipelineSucceeded = true;
      break;
    }

    if (!pipelineSucceeded && !finalContent && executedTools.length > 0) {
      finalContent = buildLocalToolFallbackAnswer(executedTools, searchResults, searchQuery);
    } else if (!finalContent.trim() && (executedTools.length > 0 || searchResults.length > 0)) {
      finalContent = buildLocalToolFallbackAnswer(executedTools, searchResults, searchQuery);
    }

    const isFirstTurn = !Array.isArray(payload.history) || payload.history.length === 0;
    const userAskedIdentity =
      /^(who\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do|tell\s+me\s+about\s+yourself)\b/i.test(
        (payload.message || '').trim()
      );
    const cleanedContent = cleanAndNormalizeResponseContent(finalContent, {
      isFirstTurn,
      userAskedIdentity,
      stripEmojis: hasNoEmojiPreference,
    });

    const finalText = cleanedContent || finalContent;
    if (streamMode && !streamedAnyChunk && finalText) {
      callbacks?.onChunk?.(finalText);
    }

    const message: ChatMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      conversationId: payload.conversationId || `conv-${Date.now()}`,
      role: 'assistant',
      content: finalText,
      createdAt: new Date().toISOString(),
      status: 'complete',
      metadata: {
        provider: 'gemini',
        model: usedModel,
        fallbackUsed,
        tokens: totalPromptTokens + totalCompletionTokens,
        inputTokens: totalPromptTokens,
        outputTokens: totalCompletionTokens,
        tokensEstimated: anyEstimated,
        usageStatus: anyEstimated ? 'ESTIMATED' : 'VERIFIED',
        latencyMs: Date.now() - startedAt,
        sources: searchResults.length > 0 ? searchResults : undefined,
        searchQuery: searchQuery || undefined,
        searchPerformed,
        searchStatus,
        searchError,
        searchTrigger,
      },
    };

    const response: ChatResponsePayload = {
      conversationId: message.conversationId,
      message,
      isNewConversation: !payload.conversationId,
    };

    if (streamMode) {
      callbacks?.onStatusUpdate?.('Answer complete', {
        provider: 'gemini',
        model: usedModel,
        fallbackUsed,
        sources: searchResults.length > 0 ? searchResults : undefined,
        searchStatus,
        searchTrigger,
      });
      callbacks?.onComplete?.(response);
    }
    return response;
  },

  async sendMessage(payload: SendMessagePayload): Promise<ChatResponsePayload> {
    return this._runLocalChatPipeline(payload, false);
  },

  async sendMessageStream(
    payload: SendMessagePayload,
    callbacks?: LocalStreamCallbacks
  ): Promise<ChatResponsePayload> {
    return this._runLocalChatPipeline(payload, true, callbacks);
  },

  async generateConversationTitle(userMessage: string, assistantMessage?: string): Promise<string> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    if (!cfg.apiKey || !userMessage.trim()) return '';

    const titleModel = resolveSavedChatModel(cfg.backgroundModel || undefined, cfg.textModel);
    const titleCheck = validateModelForRole(titleModel, 'chat');
    if (!titleCheck.valid) return '';
    const snippet = [
      `User: ${userMessage.slice(0, 300)}`,
      assistantMessage ? `Assistant: ${assistantMessage.slice(0, 200)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const res = await generateOnce({
        apiKey: cfg.apiKey,
        model: titleCheck.cleaned,
        systemInstruction:
          'Write a concise 2 to 5 word title for this conversation. Output only the title without quotes or punctuation.',
        contents: [{ role: 'user', parts: [{ text: snippet }] }],
        temperature: 0.3,
        maxOutputTokens: 24,
        purpose: 'title_generation',
      });
      return res.content.replace(/^["']|["']$/g, '').trim().slice(0, 60);
    } catch {
      return '';
    }
  },

  async synthesizeSpeechBlob(payload: VoiceSynthesisRequest): Promise<{
    blob: Blob;
    mimeType: string;
    model: string;
    provider: 'gemini';
  }> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    const apiKey = cfg.voiceApiKey || cfg.apiKey;
    const requestedVoiceModel = resolveSavedVoiceModel(payload.model, cfg.voiceModel);
    const voiceCheck = validateModelForRole(requestedVoiceModel, 'tts');
    if (!voiceCheck.valid) {
      throw new LocalGeminiError(
        voiceCheck.error || 'Choose a Voice TTS model in Settings.',
        400,
        voiceCheck.code || 'MODEL_NOT_SELECTED',
        requestedVoiceModel || undefined
      );
    }
    const targetModel = voiceCheck.cleaned;

    if (!apiKey) {
      throw new LocalGeminiError(
        'GEMINI_API_KEY is not configured. Add it in Variables to use Gemini Voice.',
        503,
        'MISSING_CREDENTIALS',
        targetModel
      );
    }

    const cleanText = (payload.text || '').replace(/[*#`_\[\]]/g, '').trim();
    if (!cleanText) {
      throw new LocalGeminiError('No valid text provided for speech synthesis.', 400, 'INVALID_INPUT', targetModel);
    }

    const requestedVoice = resolveSavedVoiceName(payload.voiceId).toLowerCase();
    const voiceName = VOICE_MAP[requestedVoice] || 'Aoede';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const voiceStart = Date.now();
    try {
      const res = await fetch(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(targetModel)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: cleanText }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
            },
          }),
          signal: controller.signal,
        }
      );

      const rawText = await res.text();
      if (!res.ok) {
        throw mapHttpFailure(res.status, rawText, targetModel);
      }

      const json = rawText ? JSON.parse(rawText) : {};
      const pcmChunks: Uint8Array[] = [];
      for (const candidate of json?.candidates || []) {
        for (const part of candidate?.content?.parts || []) {
          const b64 = part?.inlineData?.data;
          if (typeof b64 === 'string' && b64.length > 0) {
            pcmChunks.push(decodeBase64ToBytes(b64));
          }
        }
      }

      if (pcmChunks.length === 0) {
        throw new LocalGeminiError(
          'Gemini voice synthesis returned empty audio data.',
          502,
          'EMPTY_AUDIO',
          targetModel
        );
      }

      const voiceUsage = json?.usageMetadata;
      const hasVoiceUsage =
        typeof voiceUsage?.promptTokenCount === 'number' &&
        (typeof voiceUsage?.candidatesTokenCount === 'number' || typeof voiceUsage?.totalTokenCount === 'number');
      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: 'voice_tts',
        promptTokens: hasVoiceUsage ? voiceUsage.promptTokenCount : undefined,
        completionTokens: hasVoiceUsage
          ? (voiceUsage.candidatesTokenCount ?? Math.max(0, (voiceUsage.totalTokenCount || 0) - voiceUsage.promptTokenCount))
          : undefined,
        totalTokens: hasVoiceUsage ? voiceUsage.totalTokenCount : undefined,
        usageStatus: hasVoiceUsage ? 'VERIFIED' : 'ESTIMATED',
        estimationMethod: hasVoiceUsage ? undefined : 'chars_div_4',
        promptChars: cleanText.length,
        completionChars: 0,
        isEstimated: !hasVoiceUsage,
        durationMs: Date.now() - voiceStart,
        status: 'ok',
      });

      const blob = pcmToWavBlob(pcmChunks, 24000, 1, 16);
      return {
        blob,
        mimeType: 'audio/wav',
        model: targetModel,
        provider: 'gemini',
      };
    } catch (err: any) {
      const mapped =
        err instanceof LocalGeminiError
          ? err
          : err?.name === 'AbortError'
          ? new LocalGeminiError('Voice synthesis timed out after 30 seconds.', 504, 'VOICE_TIMEOUT', targetModel)
          : new LocalGeminiError(
              err?.message || 'Unable to reach Gemini Voice API.',
              0,
              'NETWORK_FAILURE',
              targetModel
            );

      const failedUsage = parseLocalFailedUsage(mapped.usageMetadata);
      const isRl = mapped.status === 429 || mapped.code === 'QUOTA_EXHAUSTED';
      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: 'voice_tts',
        promptTokens: failedUsage.promptTokens,
        completionTokens: failedUsage.completionTokens,
        totalTokens: failedUsage.totalTokens,
        isEstimated: failedUsage.isEstimated,
        usageStatus: failedUsage.usageStatus,
        durationMs: Date.now() - voiceStart,
        status: isRl ? 'rate_limited' : 'error',
        errorStatusCode: mapped.status,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      });

      throw mapped;
    } finally {
      clearTimeout(timer);
    }
  },

  getLocalUsageSummary() {
    return LocalUsageTracker.getSummary();
  },

  resetLocalUsageSummary() {
    LocalUsageTracker.reset();
  },

  async testTextConnection(customModel?: string): Promise<{
    success: boolean;
    provider: 'gemini';
    model: string;
    latencyMs: number;
    code?: string;
    status: ProviderHealthStatus;
    error?: string;
  }> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    const candidateModel = resolveSavedChatModel(customModel, cfg.textModel);
    const check = validateModelForRole(candidateModel, 'chat');
    if (!check.valid) {
      return {
        success: false,
        provider: 'gemini',
        model: candidateModel,
        latencyMs: 0,
        code: check.code || 'MODEL_NOT_SELECTED',
        status: 'NOT_CONFIGURED',
        error: check.error || 'Choose a valid Gemini chat model.',
      };
    }
    const model = check.cleaned;

    if (!cfg.apiKey) {
      return {
        success: false,
        provider: 'gemini',
        model,
        latencyMs: 0,
        code: 'MISSING_CREDENTIALS',
        status: 'NOT_CONFIGURED',
        error: 'GEMINI_API_KEY is not set in Variables.',
      };
    }

    const startedAt = Date.now();
    try {
      await generateOnce({
        apiKey: cfg.apiKey,
        model,
        systemInstruction: 'Respond with exactly one word: ping',
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        temperature: 0.1,
        maxOutputTokens: 16,
      });
      return {
        success: true,
        provider: 'gemini',
        model,
        latencyMs: Date.now() - startedAt,
        code: 'CONNECTED',
        status: 'CONNECTED',
      };
    } catch (err: any) {
      return {
        success: false,
        provider: 'gemini',
        model,
        latencyMs: Date.now() - startedAt,
        code: err?.code || 'UNAVAILABLE',
        status: (err?.code as ProviderHealthStatus) || 'UNAVAILABLE',
        error: err?.message || 'Gemini chat connection failed.',
      };
    }
  },

  async testVoiceConnection(customModel?: string): Promise<{
    success: boolean;
    provider: 'gemini';
    model: string;
    voiceId?: string;
    latencyMs: number;
    audioUrl?: string;
    code?: string;
    status: ProviderHealthStatus;
    error?: string;
    message?: string;
  }> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    const candidateModel = resolveSavedVoiceModel(customModel, cfg.voiceModel);
    const check = validateModelForRole(candidateModel, 'tts');
    if (!check.valid) {
      return {
        success: false,
        provider: 'gemini',
        model: candidateModel,
        voiceId: 'Aoede (Aura)',
        latencyMs: 0,
        code: check.code || 'MODEL_NOT_SELECTED',
        status: 'NOT_CONFIGURED',
        error: check.error || 'Choose a valid Gemini TTS voice model.',
      };
    }
    const model = check.cleaned;

    if (!cfg.voiceApiKey && !cfg.apiKey) {
      return {
        success: false,
        provider: 'gemini',
        model,
        voiceId: 'Aoede (Aura)',
        latencyMs: 0,
        code: 'NOT_CONFIGURED',
        status: 'NOT_CONFIGURED',
        error: 'GEMINI_API_KEY is not set in Variables.',
      };
    }

    const startedAt = Date.now();
    try {
      const synth = await this.synthesizeSpeechBlob({
        text: 'JEXA voice system online.',
        voiceId: resolveSavedVoiceName(),
        provider: 'gemini',
        model,
      });
      const audioUrl = URL.createObjectURL(synth.blob);
      return {
        success: true,
        provider: 'gemini',
        model,
        voiceId: 'Aoede (Aura)',
        latencyMs: Date.now() - startedAt,
        audioUrl,
        code: 'CONNECTED',
        status: 'CONNECTED',
        message: 'Voice generated successfully',
      };
    } catch (err: any) {
      return {
        success: false,
        provider: 'gemini',
        model,
        voiceId: 'Aoede (Aura)',
        latencyMs: Date.now() - startedAt,
        code: err?.code || 'UNAVAILABLE',
        status: (err?.code as ProviderHealthStatus) || 'UNAVAILABLE',
        error: err?.message || 'Gemini Voice test failed.',
      };
    }
  },
};
