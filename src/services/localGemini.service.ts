import {
  BrainProfile,
  ChatMessage,
  ChatResponsePayload,
  ProviderHealthStatus,
  ProviderStatus,
  SendMessagePayload,
  VoiceSynthesisRequest,
  validateModelForRole,
  formatCleanProviderError,
} from '../../shared/types';
import { LocalConfigManager } from '../../shared/config/local-config';
import { getModelSelection } from '../../shared/config/model-selection';
import { initVariablesStorage } from './variablesStorage';
import { assembleConversationContext } from '../../ai/brain/context-handler';
import { cleanAndNormalizeResponseContent } from '../../ai/brain/response-cleaner';
import { LocalUsageTracker, LocalUsagePurpose, LocalUsageStatusLabel } from './localUsageTracker';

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
    status: string,
    details?: {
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

function prepareSharedLocalPrompt(payload: SendMessagePayload): {
  systemInstruction: string;
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  hasNoEmojiPreference?: boolean;
} {
  const assembled = assembleConversationContext({
    personality: (payload.personaId as any) || 'empathetic_companion',
    history: Array.isArray(payload.history) ? payload.history : [],
    currentMessage: payload.message,
    userContext: payload.userContext,
    isVoiceMode: Boolean(payload.isVoiceMode),
    isStandaloneOnDevice: true,
    includeTools: false,
    availableTools: [],
  });

  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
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
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>,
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

function extractTextFromCandidate(json: any): string {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
    .map((p: any) => p.text)
    .join('');
}

async function generateOnce(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  temperature: number;
  maxOutputTokens: number;
  purpose?: LocalUsagePurpose;
  messageId?: string;
  isFailover?: boolean;
  failoverFromModel?: string;
  baseAttempt?: number;
}): Promise<{
  content: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: LocalUsageStatusLabel;
  estimationMethod?: string;
}> {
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

    try {
      const res = await fetch(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(params.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': params.apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: params.systemInstruction }] },
            contents: params.contents,
            generationConfig,
          }),
          signal: controller.signal,
        }
      );

      const rawText = await res.text();
      if (!res.ok) {
        throw mapHttpFailure(res.status, rawText, params.model);
      }

      const json = rawText ? JSON.parse(rawText) : {};
      const content = extractTextFromCandidate(json);
      const parsedUsage = parseLocalUsageMetadata(
        json?.usageMetadata,
        params.systemInstruction,
        params.contents,
        content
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

      return { content, ...parsedUsage };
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
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  temperature: number;
  maxOutputTokens: number;
  onChunk?: (chunk: string) => void;
  purpose?: LocalUsagePurpose;
  messageId?: string;
  isFailover?: boolean;
  failoverFromModel?: string;
  baseAttempt?: number;
}): Promise<{
  content: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  isEstimated: boolean;
  usageStatus: LocalUsageStatusLabel;
  estimationMethod?: string;
}> {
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
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: params.systemInstruction }] },
            contents: params.contents,
            generationConfig,
          }),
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
            const piece = extractTextFromCandidate(parsed);
            if (piece) {
              fullText += piece;
              params.onChunk?.(piece);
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

    return { content: fullText, ...parsedUsage };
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
    }
    throw mapped;
  } finally {
    clearTimeout(timer);
  }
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
        type: 'in_memory_fallback',
        isConfigured: false,
        status: 'unconfigured_fallback',
      },
      isProductionReady: hasTextKey && hasTextModel && hasVoiceKey && hasVoiceModel,
    };
  },

  async sendMessage(payload: SendMessagePayload): Promise<ChatResponsePayload> {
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

    const { systemInstruction, contents, hasNoEmojiPreference } = prepareSharedLocalPrompt(payload);
    const startedAt = Date.now();
    const userMessageId = payload.messageId?.trim() || `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const candidates = buildLocalFallbackOrder(primaryModel, backupModel, backupEnabled);
    let usedModel = primaryModel;
    let fallbackUsed = false;
    let result: {
      content: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      isEstimated: boolean;
      usageStatus: LocalUsageStatusLabel;
      estimationMethod?: string;
    } | null = null;
    let lastError: any = null;

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const isFailover = i > 0;
      if (isFailover) {
        fallbackUsed = true;
      }
      try {
        result = await generateOnce({
          apiKey: cfg.apiKey,
          model,
          systemInstruction,
          contents,
          temperature: cfg.temperature,
          maxOutputTokens: cfg.maxTokens,
          purpose: 'chat',
          messageId: userMessageId,
          isFailover,
          failoverFromModel: isFailover ? candidates[i - 1] : undefined,
          baseAttempt: i + 1,
        });
        usedModel = model;
        break;
      } catch (err: any) {
        lastError = err;
        if (err?.code === 'AUTHENTICATION_ERROR' || err?.code === 'MISSING_CREDENTIALS' || err?.status === 401 || err?.status === 403) {
          throw err;
        }
      }
    }

    if (!result) {
      if (lastError && typeof lastError === 'object') {
        lastError.fallbackUsed = fallbackUsed;
      }
      throw lastError;
    }

    const isFirstTurn = !Array.isArray(payload.history) || payload.history.length === 0;
    const userAskedIdentity = /^(who\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do|tell\s+me\s+about\s+yourself)\b/i.test(
      (payload.message || '').trim()
    );
    const cleanedContent = cleanAndNormalizeResponseContent(result.content, {
      isFirstTurn,
      userAskedIdentity,
      stripEmojis: hasNoEmojiPreference,
    });

    const message: ChatMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      conversationId: payload.conversationId || `conv-${Date.now()}`,
      role: 'assistant',
      content: cleanedContent || result.content,
      createdAt: new Date().toISOString(),
      status: 'complete',
      metadata: {
        provider: 'gemini',
        model: usedModel,
        fallbackUsed,
        tokens: result.totalTokens,
        inputTokens: result.promptTokens,
        outputTokens: result.completionTokens,
        tokensEstimated: result.isEstimated,
        usageStatus: result.usageStatus,
        latencyMs: Date.now() - startedAt,
      },
    };

    return {
      conversationId: message.conversationId,
      message,
      isNewConversation: !payload.conversationId,
    };
  },

  async sendMessageStream(
    payload: SendMessagePayload,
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

    const { systemInstruction, contents, hasNoEmojiPreference } = prepareSharedLocalPrompt(payload);
    const startedAt = Date.now();
    const userMessageId = payload.messageId?.trim() || `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const candidates = buildLocalFallbackOrder(primaryModel, backupModel, backupEnabled);
    let usedModel = primaryModel;
    let fallbackUsed = false;
    let streamedAnyChunk = false;
    let result: {
      content: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      isEstimated: boolean;
      usageStatus: LocalUsageStatusLabel;
      estimationMethod?: string;
    } | null = null;
    let lastError: any = null;

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const isFallback = i > 0;
      if (isFallback) {
        fallbackUsed = true;
        callbacks?.onStatusUpdate?.('Retrying…', {
          provider: 'gemini',
          model,
          fallbackUsed: true,
        });
      } else {
        callbacks?.onStatusUpdate?.('Thinking...', {
          provider: 'gemini',
          model,
          fallbackUsed: false,
        });
      }

      try {
        result = await streamOnce({
          apiKey: cfg.apiKey,
          model,
          systemInstruction,
          contents,
          temperature: cfg.temperature,
          maxOutputTokens: cfg.maxTokens,
          onChunk: (chunk) => {
            if (chunk) streamedAnyChunk = true;
            callbacks?.onChunk?.(chunk);
          },
          purpose: 'chat',
          messageId: userMessageId,
          isFailover: isFallback,
          failoverFromModel: isFallback ? candidates[i - 1] : undefined,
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

    if (!result) {
      if (lastError && typeof lastError === 'object') {
        lastError.fallbackUsed = fallbackUsed;
      }
      throw lastError;
    }

    const isFirstTurnStream = !Array.isArray(payload.history) || payload.history.length === 0;
    const userAskedIdentityStream = /^(who\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do|tell\s+me\s+about\s+yourself)\b/i.test(
      (payload.message || '').trim()
    );
    const cleanedStreamContent = cleanAndNormalizeResponseContent(result.content, {
      isFirstTurn: isFirstTurnStream,
      userAskedIdentity: userAskedIdentityStream,
      stripEmojis: hasNoEmojiPreference,
    });

    const message: ChatMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      conversationId: payload.conversationId || `conv-${Date.now()}`,
      role: 'assistant',
      content: cleanedStreamContent || result.content,
      createdAt: new Date().toISOString(),
      status: 'complete',
      metadata: {
        provider: 'gemini',
        model: usedModel,
        fallbackUsed,
        tokens: result.totalTokens,
        inputTokens: result.promptTokens,
        outputTokens: result.completionTokens,
        tokensEstimated: result.isEstimated,
        usageStatus: result.usageStatus,
        latencyMs: Date.now() - startedAt,
      },
    };

    const response: ChatResponsePayload = {
      conversationId: message.conversationId,
      message,
      isNewConversation: !payload.conversationId,
    };

    callbacks?.onStatusUpdate?.('Answer complete', {
      provider: 'gemini',
      model: usedModel,
      fallbackUsed,
    });
    callbacks?.onComplete?.(response);
    return response;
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
