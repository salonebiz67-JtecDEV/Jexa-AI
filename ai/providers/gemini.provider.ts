import { GoogleGenAI, FunctionCallingConfigMode } from '@google/genai';
import { ITextAIProvider, TextGenerationRequest, TextGenerationResponse, ToolCallRequest } from './text-provider.interface';
import {
  TextProviderType,
  ProviderError,
  formatCleanProviderError,
  validateModelForRole,
} from '../../shared/types/provider';
import { ErrorLogService } from '../../backend/src/services/error-log.service';
import { UsageTracker } from '../../backend/src/services/usage-tracker.service';
import { LocalConfigManager } from '../../shared/config/local-config';

function sanitizeGeminiSchemaProperty(prop: any): Record<string, any> {
  if (!prop || typeof prop !== 'object') {
    return { type: 'string' };
  }

  const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : 'string';
  const clean: Record<string, any> = {
    type: rawType,
  };

  if (typeof prop.description === 'string' && prop.description.trim()) {
    clean.description = prop.description.trim();
  }

  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    clean.enum = prop.enum.map((v: any) => String(v));
  }

  if (rawType === 'array') {
    clean.items = prop.items
      ? sanitizeGeminiSchemaProperty(prop.items)
      : { type: 'string' };
  } else if (rawType === 'object' && prop.properties && typeof prop.properties === 'object') {
    const nestedProps: Record<string, any> = {};
    for (const [k, v] of Object.entries(prop.properties)) {
      nestedProps[k] = sanitizeGeminiSchemaProperty(v);
    }
    clean.properties = nestedProps;
    if (Array.isArray(prop.required) && prop.required.length > 0) {
      clean.required = prop.required;
    }
  }

  return clean;
}

function sanitizeToolParametersForGemini(params: any): Record<string, any> {
  const props: Record<string, any> = {};
  if (params?.properties && typeof params.properties === 'object') {
    for (const [key, val] of Object.entries(params.properties)) {
      props[key] = sanitizeGeminiSchemaProperty(val);
    }
  }
  const result: Record<string, any> = {
    type: 'object',
    properties: props,
  };
  if (Array.isArray(params?.required) && params.required.length > 0) {
    result.required = params.required.filter((r: any) => typeof r === 'string' && r in props);
  }
  return result;
}

function extractDetectedCalls(response: any): {
  detectedCalls: ToolCallRequest[];
  candidateParts: any[] | undefined;
} {
  const candidateParts = response?.candidates?.[0]?.content?.parts;
  let detectedCalls: ToolCallRequest[] = [];

  if (Array.isArray(response?.functionCalls) && response.functionCalls.length > 0) {
    detectedCalls = response.functionCalls.map((fc: any, idx: number) => ({
      id: `call_${Date.now()}_${idx}`,
      name: fc.name,
      args: fc.args || {},
    }));
  } else if (Array.isArray(candidateParts)) {
    const functionCallParts = candidateParts.filter((p: any) => Boolean(p?.functionCall));
    if (functionCallParts.length > 0) {
      detectedCalls = functionCallParts.map((p: any, idx: number) => ({
        id: `call_${Date.now()}_${idx}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
      }));
    }
  }

  return { detectedCalls, candidateParts };
}

function extractRawErrorDetail(err: any): string {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  const parts: string[] = [];
  if (err.status || err.statusCode) {
    parts.push(`HTTP ${err.status || err.statusCode}`);
  }
  if (err.code) {
    parts.push(`Code: ${err.code}`);
  }
  if (err.message) {
    parts.push(String(err.message));
  }
  return parts.join(' | ') || String(err);
}

function estimatePromptTokens(request: TextGenerationRequest): number {
  const sysLen = request.systemPrompt?.length || 0;
  const msgLen = (request.messages || []).reduce((acc, m) => acc + (m.content?.length || 0), 0);
  return Math.max(1, Math.ceil((sysLen + msgLen) / 4));
}

function parseGeminiUsageMetadata(
  usageMeta: any,
  request: TextGenerationRequest,
  responseText: string
): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageStatus: 'VERIFIED' | 'ESTIMATED';
  isEstimated: boolean;
  estimationMethod?: string;
} {
  const hasPrompt = typeof usageMeta?.promptTokenCount === 'number' && Number.isFinite(usageMeta.promptTokenCount);
  const hasCandidates =
    typeof usageMeta?.candidatesTokenCount === 'number' && Number.isFinite(usageMeta.candidatesTokenCount);
  const hasTotal = typeof usageMeta?.totalTokenCount === 'number' && Number.isFinite(usageMeta.totalTokenCount);

  if (hasPrompt && (hasCandidates || hasTotal)) {
    const promptTokens = Math.max(0, Math.round(usageMeta.promptTokenCount));
    const completionTokens = hasCandidates
      ? Math.max(0, Math.round(usageMeta.candidatesTokenCount))
      : Math.max(0, Math.round(usageMeta.totalTokenCount) - promptTokens);
    const totalTokens = hasTotal ? Math.max(0, Math.round(usageMeta.totalTokenCount)) : promptTokens + completionTokens;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      usageStatus: 'VERIFIED',
      isEstimated: false,
    };
  }

  const promptTokens = hasPrompt ? Math.max(0, Math.round(usageMeta.promptTokenCount)) : estimatePromptTokens(request);
  const completionTokens = hasCandidates
    ? Math.max(0, Math.round(usageMeta.candidatesTokenCount))
    : responseText.length > 0
    ? Math.ceil(responseText.length / 4)
    : 0;
  const totalTokens = hasTotal ? Math.max(0, Math.round(usageMeta.totalTokenCount)) : promptTokens + completionTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    usageStatus: 'ESTIMATED',
    isEstimated: true,
    estimationMethod: 'chars_div_4',
  };
}

function parseFailedGeminiUsage(err: any): {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  usageStatus: 'VERIFIED' | 'UNKNOWN';
  isEstimated: boolean;
} {
  const usageMeta = err?.usageMetadata || err?.response?.usageMetadata;
  const hasPrompt = typeof usageMeta?.promptTokenCount === 'number' && Number.isFinite(usageMeta.promptTokenCount);
  const hasCandidates =
    typeof usageMeta?.candidatesTokenCount === 'number' && Number.isFinite(usageMeta.candidatesTokenCount);
  const hasTotal = typeof usageMeta?.totalTokenCount === 'number' && Number.isFinite(usageMeta.totalTokenCount);

  if (hasPrompt && (hasCandidates || hasTotal)) {
    const promptTokens = Math.max(0, Math.round(usageMeta.promptTokenCount));
    const completionTokens = hasCandidates
      ? Math.max(0, Math.round(usageMeta.candidatesTokenCount))
      : Math.max(0, Math.round(usageMeta.totalTokenCount) - promptTokens);
    const totalTokens = hasTotal ? Math.max(0, Math.round(usageMeta.totalTokenCount)) : promptTokens + completionTokens;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      usageStatus: 'VERIFIED',
      isEstimated: false,
    };
  }

  return {
    usageStatus: 'UNKNOWN',
    isEstimated: false,
  };
}

function isGemini4Model(modelName: string): boolean {
  return /^gemini-4(?:-|$)/i.test((modelName || '').trim());
}

function isTransientGeminiError(err: any): boolean {
  const status = Number(err?.status || err?.statusCode || 0);
  const msg = String(err?.message || '');
  if (/exceeded your current quota|quota.*0|billing|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) {
    return false;
  }
  return (
    status === 503 ||
    status === 429 ||
    /\b503\b|high demand|overloaded|temporarily unavailable|UNAVAILABLE/i.test(msg) ||
    (/\b429\b|RESOURCE_EXHAUSTED|rate limit/i.test(msg) && !/current quota/i.test(msg))
  );
}

function waitJitteredBackoff(attempt: number, signal?: AbortSignal): Promise<void> {
  const delayMs = 350 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GeminiTextAIProvider implements ITextAIProvider {
  public readonly providerType: TextProviderType = 'gemini';
  public readonly modelName: string;
  public readonly supportsTools: boolean = true;
  private static supportsThinkingConfig: boolean = true;
  private ai: GoogleGenAI | null = null;
  private activeApiKey: string = '';
  public isConfigured: boolean = false;
  public lastError?: string;

  constructor(customModel?: string) {
    const initialCandidate = (
      customModel !== undefined
        ? customModel
        : LocalConfigManager.get('TEXT_AI_MODEL') ||
          LocalConfigManager.get('GEMINI_MODEL') ||
          LocalConfigManager.getGeminiConfig().textModel ||
          ''
    ).trim();

    if (!initialCandidate) {
      this.modelName = '';
    } else {
      const check = validateModelForRole(initialCandidate, 'chat');
      if (!check.valid) {
        console.warn(`[GeminiTextAIProvider] Ignoring invalid chat model '${initialCandidate}': ${check.error}`);
        this.modelName = '';
      } else {
        this.modelName = check.cleaned;
      }
    }
    this.syncClientFromConfig(true);
  }

  private syncClientFromConfig(logOnInit = false): GoogleGenAI | null {
    const apiKey = (LocalConfigManager.getGeminiConfig().apiKey || '').trim();
    if (!apiKey) {
      this.ai = null;
      this.activeApiKey = '';
      this.isConfigured = false;
      return null;
    }

    if (this.ai && this.activeApiKey === apiKey) {
      this.isConfigured = true;
      return this.ai;
    }

    try {
      this.ai = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      this.activeApiKey = apiKey;
      this.isConfigured = true;
      this.lastError = undefined;
      if (logOnInit) {
        console.log(`[GeminiTextAIProvider] Initialized with model: ${this.modelName || '(not selected)'}`);
      }
      return this.ai;
    } catch (err: any) {
      console.error('[GeminiTextAIProvider] Initialization error:', err);
      this.ai = null;
      this.activeApiKey = '';
      this.isConfigured = false;
      this.lastError = err.message;
      return null;
    }
  }

  private resolveRequestModel(requestedModel?: string): string {
    const candidate = (requestedModel !== undefined ? requestedModel : this.modelName || '').trim();
    const check = validateModelForRole(candidate, 'chat');
    if (!check.valid) {
      throw new ProviderError(
        check.error || 'No primary chat model is selected. Open Settings to choose a model.',
        'gemini',
        check.code || 'INVALID_MODEL_TYPE',
        400,
        candidate
      );
    }
    return check.cleaned;
  }

  private formatGeminiContents(messages: TextGenerationRequest['messages']): any[] {
    const contents: any[] = [];

    for (const m of messages) {
      if (m.role === 'tool') {
        let outputObj: any;
        try {
          outputObj = typeof m.content === 'string' ? JSON.parse(m.content) : m.content;
        } catch {
          outputObj = { output: m.content };
        }
        if (!outputObj || typeof outputObj !== 'object' || Array.isArray(outputObj)) {
          outputObj = { output: outputObj };
        }

        const fnPart = {
          functionResponse: {
            name: m.name || 'tool',
            response: outputObj,
          },
        };

        // Merge consecutive tool responses into one user turn so multi-tool calls match Gemini's contract
        const prev = contents[contents.length - 1];
        if (
          prev &&
          prev.role === 'user' &&
          Array.isArray(prev.parts) &&
          prev.parts.some((p: any) => Boolean(p?.functionResponse))
        ) {
          prev.parts.push(fnPart);
        } else {
          contents.push({
            role: 'user',
            parts: [fnPart],
          });
        }
      } else if (m.role === 'assistant') {
        if (m.rawModelParts && Array.isArray(m.rawModelParts) && m.rawModelParts.length > 0) {
          contents.push({
            role: 'model',
            parts: m.rawModelParts,
          });
          continue;
        }

        const parts: any[] = [];
        if (m.toolCalls && m.toolCalls.length > 0) {
          for (const tc of m.toolCalls) {
            parts.push({
              functionCall: {
                name: tc.name,
                args: tc.args || {},
              },
            });
          }
        }
        if (m.content) {
          parts.push({ text: m.content });
        }
        if (parts.length === 0) {
          parts.push({ text: '' });
        }
        contents.push({
          role: 'model',
          parts,
        });
      } else {
        const textPart = { text: m.content || '' };
        const prev = contents[contents.length - 1];
        if (
          prev &&
          prev.role === 'user' &&
          Array.isArray(prev.parts) &&
          prev.parts.every((p: any) => typeof p?.text === 'string')
        ) {
          prev.parts.push(textPart);
        } else {
          contents.push({
            role: 'user',
            parts: [textPart],
          });
        }
      }
    }

    // Drop any leading model turns so conversation always starts with a user turn
    while (contents.length > 0 && contents[0].role === 'model') {
      contents.shift();
    }

    return contents;
  }

  public async generateResponse(request: TextGenerationRequest): Promise<TextGenerationResponse> {
    const targetModel = this.resolveRequestModel(request.model);
    const aiClient = this.syncClientFromConfig();
    if (!aiClient || !this.isConfigured) {
      const missingErr = new ProviderError(
        'Gemini AI service is unconfigured. Set GEMINI_API_KEY in Variables or environment settings.',
        'gemini',
        'MISSING_CREDENTIALS',
        400,
        targetModel
      );
      UsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: request.purpose || 'chat',
        usageStatus: 'UNKNOWN',
        durationMs: 0,
        status: 'error',
        messageId: request.messageId,
        attemptNumber: request.attemptNumber ?? 1,
        isRetry: Boolean(request.isRetry),
        isFailover: Boolean(request.isFailover),
        failoverFromModel: request.failoverFromModel,
        errorStatusCode: 400,
        errorCode: 'MISSING_CREDENTIALS',
        errorMessage: missingErr.message,
      });
      throw missingErr;
    }

    const contents = this.formatGeminiContents(request.messages);

    const maxTokens = request.maxTokens ?? 4096;
    const isG4 = isGemini4Model(targetModel);
    const config: any = {
      systemInstruction: request.systemPrompt,
      maxOutputTokens: maxTokens,
    };

    // Gemini 4 models do not accept deprecated sampling parameters (temperature) or thinkingBudget
    if (!isG4) {
      config.temperature = request.temperature ?? 0.7;
      if (GeminiTextAIProvider.supportsThinkingConfig && maxTokens > 300) {
        config.thinkingConfig = {
          thinkingBudget: 256,
        };
      }
    }

    if (request.tools && request.tools.length > 0 && request.toolChoice !== 'none') {
      config.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeToolParametersForGemini(t.parameters),
          })),
        },
      ];
      if (request.toolChoice === 'required') {
        config.toolConfig = {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.ANY,
          },
        };
      }
    }

    // 30 second timeout controller for this call
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 30000);
    config.abortSignal = controller.signal;

    let lastError: any = null;
    const baseAttempt = request.attemptNumber ?? 1;

    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const attemptStartTime = Date.now();
        const effectiveAttempt = baseAttempt + attempt - 1;
        const isAttemptRetry = Boolean(request.isRetry) || attempt > 1;

        try {
          const response = await aiClient.models.generateContent({
            model: targetModel,
            contents,
            config,
          });

          const responseText = response.text || '';
          this.lastError = undefined;

          const { detectedCalls, candidateParts } = extractDetectedCalls(response);
          const hasToolCalls = detectedCalls.length > 0;
          const rawFinishReason = response.candidates?.[0]?.finishReason;
          const finishReason: TextGenerationResponse['finishReason'] = hasToolCalls
            ? 'tool_call'
            : rawFinishReason === 'MAX_TOKENS'
            ? 'length'
            : 'stop';

          const parsedUsage = parseGeminiUsageMetadata((response as any).usageMetadata, request, responseText);

          UsageTracker.recordAICall({
            provider: 'gemini',
            model: targetModel,
            purpose: request.purpose || (hasToolCalls ? 'tool_round' : 'chat'),
            promptTokens: parsedUsage.promptTokens,
            completionTokens: parsedUsage.completionTokens,
            totalTokens: parsedUsage.totalTokens,
            isEstimated: parsedUsage.isEstimated,
            usageStatus: parsedUsage.usageStatus,
            estimationMethod: parsedUsage.estimationMethod,
            durationMs: Date.now() - attemptStartTime,
            status: 'ok',
            messageId: request.messageId,
            attemptNumber: effectiveAttempt,
            isRetry: isAttemptRetry,
            isFailover: Boolean(request.isFailover),
            failoverFromModel: request.failoverFromModel,
          });

          return {
            content: responseText,
            model: targetModel,
            provider: this.providerType,
            tokensUsed: {
              prompt: parsedUsage.promptTokens,
              completion: parsedUsage.completionTokens,
              total: parsedUsage.totalTokens,
              isEstimated: parsedUsage.isEstimated,
              usageStatus: parsedUsage.usageStatus,
              estimationMethod: parsedUsage.estimationMethod,
            },
            isMock: false,
            finishReason,
            toolCalls: hasToolCalls ? detectedCalls : undefined,
            rawModelParts: candidateParts,
          };
        } catch (error: any) {
          lastError = error;

          if (controller.signal.aborted) {
            const timeoutErr = new ProviderError(
              'Gemini request timed out after 30 seconds.',
              'gemini',
              'PROVIDER_TIMEOUT',
              504,
              targetModel
            );
            lastError = timeoutErr;
            UsageTracker.recordAICall({
              provider: 'gemini',
              model: targetModel,
              purpose: request.purpose || 'chat',
              usageStatus: 'UNKNOWN',
              durationMs: Date.now() - attemptStartTime,
              status: 'error',
              messageId: request.messageId,
              attemptNumber: effectiveAttempt,
              isRetry: isAttemptRetry,
              isFailover: Boolean(request.isFailover),
              failoverFromModel: request.failoverFromModel,
              errorStatusCode: 504,
              errorCode: 'PROVIDER_TIMEOUT',
              errorMessage: timeoutErr.message,
              errorDetails: timeoutErr.message,
            });
            break;
          }

          const msg = String(error?.message || '');
          const isThinkingConfigRejection =
            config.thinkingConfig &&
            (/thinking[-_]?config|thinking[-_]?budget|thinking_process/i.test(msg) ||
              (msg.includes('INVALID_ARGUMENT') && /thinking/i.test(msg)));

          if (isThinkingConfigRejection) {
            const rejectedFormatted = formatCleanProviderError(error);
            const rejectedUsage = parseFailedGeminiUsage(error);
            UsageTracker.recordAICall({
              provider: 'gemini',
              model: targetModel,
              purpose: request.purpose || 'chat',
              promptTokens: rejectedUsage.promptTokens,
              completionTokens: rejectedUsage.completionTokens,
              totalTokens: rejectedUsage.totalTokens,
              isEstimated: rejectedUsage.isEstimated,
              usageStatus: rejectedUsage.usageStatus,
              durationMs: Date.now() - attemptStartTime,
              status: 'error',
              messageId: request.messageId,
              attemptNumber: effectiveAttempt,
              isRetry: isAttemptRetry,
              isFailover: Boolean(request.isFailover),
              failoverFromModel: request.failoverFromModel,
              errorStatusCode: rejectedFormatted.statusCode,
              errorCode: rejectedFormatted.code,
              errorMessage: rejectedFormatted.cleanMessage,
              errorDetails: extractRawErrorDetail(error),
            });

            console.warn('[GeminiTextAIProvider] API rejected thinkingConfig. Disabling thinkingConfig and retrying once...');
            GeminiTextAIProvider.supportsThinkingConfig = false;
            delete config.thinkingConfig;
            const retryStartTime = Date.now();
            try {
              const retryResponse = await aiClient.models.generateContent({
                model: targetModel,
                contents,
                config,
              });
              const retryText = retryResponse.text || '';
              this.lastError = undefined;
              const { detectedCalls: retryCalls, candidateParts: retryParts } = extractDetectedCalls(retryResponse);
              const retryHasTools = retryCalls.length > 0;
              const retryRawFinish = retryResponse.candidates?.[0]?.finishReason;
              const retryFinish: TextGenerationResponse['finishReason'] = retryHasTools
                ? 'tool_call'
                : retryRawFinish === 'MAX_TOKENS'
                ? 'length'
                : 'stop';

              const retryUsage = parseGeminiUsageMetadata((retryResponse as any).usageMetadata, request, retryText);

              UsageTracker.recordAICall({
                provider: 'gemini',
                model: targetModel,
                purpose: request.purpose || (retryHasTools ? 'tool_round' : 'chat'),
                promptTokens: retryUsage.promptTokens,
                completionTokens: retryUsage.completionTokens,
                totalTokens: retryUsage.totalTokens,
                isEstimated: retryUsage.isEstimated,
                usageStatus: retryUsage.usageStatus,
                estimationMethod: retryUsage.estimationMethod,
                durationMs: Date.now() - retryStartTime,
                status: 'ok',
                messageId: request.messageId,
                attemptNumber: effectiveAttempt + 1,
                isRetry: true,
                isFailover: Boolean(request.isFailover),
                failoverFromModel: request.failoverFromModel,
              });

              return {
                content: retryText,
                model: targetModel,
                provider: this.providerType,
                tokensUsed: {
                  prompt: retryUsage.promptTokens,
                  completion: retryUsage.completionTokens,
                  total: retryUsage.totalTokens,
                  isEstimated: retryUsage.isEstimated,
                  usageStatus: retryUsage.usageStatus,
                  estimationMethod: retryUsage.estimationMethod,
                },
                isMock: false,
                finishReason: retryFinish,
                toolCalls: retryHasTools ? retryCalls : undefined,
                rawModelParts: retryParts,
              };
            } catch (retryErr: any) {
              lastError = retryErr;
              const formattedRetryErr = formatCleanProviderError(retryErr);
              const retryFailedUsage = parseFailedGeminiUsage(retryErr);
              UsageTracker.recordAICall({
                provider: 'gemini',
                model: targetModel,
                purpose: request.purpose || 'chat',
                promptTokens: retryFailedUsage.promptTokens,
                completionTokens: retryFailedUsage.completionTokens,
                totalTokens: retryFailedUsage.totalTokens,
                isEstimated: retryFailedUsage.isEstimated,
                usageStatus: retryFailedUsage.usageStatus,
                durationMs: Date.now() - retryStartTime,
                status:
                  formattedRetryErr.code === 'QUOTA_EXHAUSTED' || formattedRetryErr.statusCode === 429
                    ? 'rate_limited'
                    : 'error',
                messageId: request.messageId,
                attemptNumber: effectiveAttempt + 1,
                isRetry: true,
                isFailover: Boolean(request.isFailover),
                failoverFromModel: request.failoverFromModel,
                errorStatusCode: formattedRetryErr.statusCode,
                errorCode: formattedRetryErr.code,
                errorMessage: formattedRetryErr.cleanMessage,
                errorDetails: extractRawErrorDetail(retryErr),
              });
            }
            break;
          }

          // Record this failed provider attempt separately
          const attemptFormatted = formatCleanProviderError(error);
          const failedUsage = parseFailedGeminiUsage(error);
          const isRateLimited = attemptFormatted.code === 'QUOTA_EXHAUSTED' || attemptFormatted.statusCode === 429;
          UsageTracker.recordAICall({
            provider: 'gemini',
            model: targetModel,
            purpose: request.purpose || 'chat',
            promptTokens: failedUsage.promptTokens,
            completionTokens: failedUsage.completionTokens,
            totalTokens: failedUsage.totalTokens,
            isEstimated: failedUsage.isEstimated,
            usageStatus: failedUsage.usageStatus,
            durationMs: Date.now() - attemptStartTime,
            status: isRateLimited ? 'rate_limited' : 'error',
            messageId: request.messageId,
            attemptNumber: effectiveAttempt,
            isRetry: isAttemptRetry,
            isFailover: Boolean(request.isFailover),
            failoverFromModel: request.failoverFromModel,
            errorStatusCode: attemptFormatted.statusCode,
            errorCode: attemptFormatted.code,
            errorMessage: attemptFormatted.cleanMessage,
            errorDetails: extractRawErrorDetail(error),
            metadata: { error: attemptFormatted.cleanMessage, code: attemptFormatted.code, statusCode: attemptFormatted.statusCode },
          });

          if (attempt < 2 && isTransientGeminiError(error)) {
            await waitJitteredBackoff(attempt, controller.signal);
            if (!controller.signal.aborted) {
              continue;
            }
          }
          break;
        }
      }

      if (lastError && typeof lastError === 'object') {
        (lastError as any).provider = 'gemini';
        (lastError as any).model = targetModel;
      }
      ErrorLogService.log('ai_provider', lastError, { provider: 'gemini', model: targetModel });
      const formatted = formatCleanProviderError(lastError);
      this.lastError = formatted.cleanMessage;

      throw new ProviderError(
        formatted.cleanMessage,
        'gemini',
        formatted.code,
        formatted.statusCode,
        targetModel,
        formatted.retryAfterSeconds
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  public async streamResponse(
    request: TextGenerationRequest,
    onChunk: (chunk: string, isLast: boolean) => void
  ): Promise<TextGenerationResponse> {
    const targetModel = this.resolveRequestModel(request.model);
    const aiClient = this.syncClientFromConfig();
    if (!aiClient || !this.isConfigured) {
      const missingErr = new ProviderError(
        'Gemini AI service is unconfigured. Set GEMINI_API_KEY.',
        'gemini',
        'MISSING_CREDENTIALS',
        400,
        targetModel
      );
      UsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: request.purpose || 'chat',
        usageStatus: 'UNKNOWN',
        durationMs: 0,
        status: 'error',
        messageId: request.messageId,
        attemptNumber: request.attemptNumber ?? 1,
        isRetry: Boolean(request.isRetry),
        isFailover: Boolean(request.isFailover),
        failoverFromModel: request.failoverFromModel,
        errorStatusCode: 400,
        errorCode: 'MISSING_CREDENTIALS',
        errorMessage: missingErr.message,
      });
      throw missingErr;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 30000);

    const streamStartTime = Date.now();
    let streamUsageRecorded = false;
    let activeAttempt = request.attemptNumber ?? 1;
    let activeIsRetry = Boolean(request.isRetry);

    try {
      const contents = this.formatGeminiContents(request.messages);

      const maxTokens = request.maxTokens ?? 4096;
      const isG4 = isGemini4Model(targetModel);
      const config: any = {
        systemInstruction: request.systemPrompt,
        maxOutputTokens: maxTokens,
        abortSignal: controller.signal,
      };

      if (!isG4) {
        config.temperature = request.temperature ?? 0.7;
        if (GeminiTextAIProvider.supportsThinkingConfig && maxTokens > 300) {
          config.thinkingConfig = {
            thinkingBudget: 256,
          };
        }
      }

      let responseStream: any;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const attemptStart = Date.now();
        activeAttempt = (request.attemptNumber ?? 1) + attempt - 1;
        activeIsRetry = Boolean(request.isRetry) || attempt > 1;
        try {
          responseStream = await aiClient.models.generateContentStream({
            model: targetModel,
            contents,
            config,
          });
          break;
        } catch (streamInitErr: any) {
          if (controller.signal.aborted) {
            throw new ProviderError(
              'Gemini stream request timed out after 30 seconds.',
              'gemini',
              'PROVIDER_TIMEOUT',
              504,
              targetModel
            );
          }
          const msg = String(streamInitErr?.message || '');
          const isThinkingReject =
            config.thinkingConfig &&
            (/thinking[-_]?config|thinking[-_]?budget|thinking_process/i.test(msg) ||
              (msg.includes('INVALID_ARGUMENT') && /thinking/i.test(msg)));

          if (isThinkingReject) {
            const rejFmt = formatCleanProviderError(streamInitErr);
            const rejUsage = parseFailedGeminiUsage(streamInitErr);
            UsageTracker.recordAICall({
              provider: 'gemini',
              model: targetModel,
              purpose: request.purpose || 'chat',
              promptTokens: rejUsage.promptTokens,
              completionTokens: rejUsage.completionTokens,
              totalTokens: rejUsage.totalTokens,
              isEstimated: rejUsage.isEstimated,
              usageStatus: rejUsage.usageStatus,
              durationMs: Date.now() - attemptStart,
              status: 'error',
              messageId: request.messageId,
              attemptNumber: activeAttempt,
              isRetry: activeIsRetry,
              isFailover: Boolean(request.isFailover),
              failoverFromModel: request.failoverFromModel,
              errorStatusCode: rejFmt.statusCode,
              errorCode: rejFmt.code,
              errorMessage: rejFmt.cleanMessage,
              errorDetails: extractRawErrorDetail(streamInitErr),
            });

            GeminiTextAIProvider.supportsThinkingConfig = false;
            delete config.thinkingConfig;
            activeAttempt += 1;
            activeIsRetry = true;
            responseStream = await aiClient.models.generateContentStream({
              model: targetModel,
              contents,
              config,
            });
            break;
          }

          if (attempt < 2 && isTransientGeminiError(streamInitErr)) {
            const initFmt = formatCleanProviderError(streamInitErr);
            const initUsage = parseFailedGeminiUsage(streamInitErr);
            const isRl = initFmt.code === 'QUOTA_EXHAUSTED' || initFmt.statusCode === 429;
            UsageTracker.recordAICall({
              provider: 'gemini',
              model: targetModel,
              purpose: request.purpose || 'chat',
              promptTokens: initUsage.promptTokens,
              completionTokens: initUsage.completionTokens,
              totalTokens: initUsage.totalTokens,
              isEstimated: initUsage.isEstimated,
              usageStatus: initUsage.usageStatus,
              durationMs: Date.now() - attemptStart,
              status: isRl ? 'rate_limited' : 'error',
              messageId: request.messageId,
              attemptNumber: activeAttempt,
              isRetry: activeIsRetry,
              isFailover: Boolean(request.isFailover),
              failoverFromModel: request.failoverFromModel,
              errorStatusCode: initFmt.statusCode,
              errorCode: initFmt.code,
              errorMessage: initFmt.cleanMessage,
              errorDetails: extractRawErrorDetail(streamInitErr),
            });
            await waitJitteredBackoff(attempt, controller.signal);
            if (!controller.signal.aborted) {
              continue;
            }
          }
          throw streamInitErr;
        }
      }

      let fullText = '';
      let usageMeta: any = null;
      let rawFinishReason: string | undefined;

      for await (const chunk of responseStream) {
        if (controller.signal.aborted) {
          throw new ProviderError(
            'Gemini stream request timed out after 30 seconds.',
            'gemini',
            'PROVIDER_TIMEOUT',
            504,
            targetModel
          );
        }
        if ((chunk as any)?.usageMetadata) {
          usageMeta = (chunk as any).usageMetadata;
        }
        if ((chunk as any)?.candidates?.[0]?.finishReason) {
          rawFinishReason = (chunk as any).candidates[0].finishReason;
        }
        const piece = chunk.text || '';
        fullText += piece;
        onChunk(piece, false);
      }

      onChunk('', true);
      this.lastError = undefined;

      const parsedUsage = parseGeminiUsageMetadata(usageMeta, request, fullText);
      streamUsageRecorded = true;

      UsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: request.purpose || 'chat',
        promptTokens: parsedUsage.promptTokens,
        completionTokens: parsedUsage.completionTokens,
        totalTokens: parsedUsage.totalTokens,
        isEstimated: parsedUsage.isEstimated,
        usageStatus: parsedUsage.usageStatus,
        estimationMethod: parsedUsage.estimationMethod,
        durationMs: Date.now() - streamStartTime,
        status: 'ok',
        messageId: request.messageId,
        attemptNumber: activeAttempt,
        isRetry: activeIsRetry,
        isFailover: Boolean(request.isFailover),
        failoverFromModel: request.failoverFromModel,
      });

      return {
        content: fullText,
        model: targetModel,
        provider: this.providerType,
        tokensUsed: {
          prompt: parsedUsage.promptTokens,
          completion: parsedUsage.completionTokens,
          total: parsedUsage.totalTokens,
          isEstimated: parsedUsage.isEstimated,
          usageStatus: parsedUsage.usageStatus,
          estimationMethod: parsedUsage.estimationMethod,
        },
        isMock: false,
        finishReason: rawFinishReason === 'MAX_TOKENS' ? 'length' : 'stop',
      };
    } catch (error: any) {
      if (controller.signal.aborted || error?.code === 'PROVIDER_TIMEOUT') {
        const timeoutErr = new ProviderError(
          'Gemini stream request timed out after 30 seconds.',
          'gemini',
          'PROVIDER_TIMEOUT',
          504,
          targetModel
        );
        ErrorLogService.log('ai_provider', timeoutErr, { provider: 'gemini', model: targetModel, stream: true });
        this.lastError = timeoutErr.message;
        if (!streamUsageRecorded) {
          UsageTracker.recordAICall({
            provider: 'gemini',
            model: targetModel,
            purpose: request.purpose || 'chat',
            usageStatus: 'UNKNOWN',
            durationMs: Date.now() - streamStartTime,
            status: 'error',
            messageId: request.messageId,
            attemptNumber: activeAttempt,
            isRetry: activeIsRetry,
            isFailover: Boolean(request.isFailover),
            failoverFromModel: request.failoverFromModel,
            errorStatusCode: 504,
            errorCode: 'PROVIDER_TIMEOUT',
            errorMessage: timeoutErr.message,
            errorDetails: timeoutErr.message,
            metadata: { timeout: true },
          });
        }
        throw timeoutErr;
      }

      if (error && typeof error === 'object') {
        (error as any).provider = 'gemini';
        (error as any).model = targetModel;
      }
      ErrorLogService.log('ai_provider', error, { provider: 'gemini', model: targetModel, stream: true });
      const formatted = formatCleanProviderError(error);
      const rawDetail = extractRawErrorDetail(error);
      this.lastError = formatted.cleanMessage;

      if (!streamUsageRecorded) {
        const isRateLimited = formatted.code === 'QUOTA_EXHAUSTED' || formatted.statusCode === 429;
        const failedUsage = parseFailedGeminiUsage(error);
        UsageTracker.recordAICall({
          provider: 'gemini',
          model: targetModel,
          purpose: request.purpose || 'chat',
          promptTokens: failedUsage.promptTokens,
          completionTokens: failedUsage.completionTokens,
          totalTokens: failedUsage.totalTokens,
          isEstimated: failedUsage.isEstimated,
          usageStatus: failedUsage.usageStatus,
          durationMs: Date.now() - streamStartTime,
          status: isRateLimited ? 'rate_limited' : 'error',
          messageId: request.messageId,
          attemptNumber: activeAttempt,
          isRetry: activeIsRetry,
          isFailover: Boolean(request.isFailover),
          failoverFromModel: request.failoverFromModel,
          errorStatusCode: formatted.statusCode,
          errorCode: formatted.code,
          errorMessage: formatted.cleanMessage,
          errorDetails: rawDetail,
          metadata: { error: formatted.cleanMessage, code: formatted.code, statusCode: formatted.statusCode },
        });
      }

      throw new ProviderError(
        formatted.cleanMessage,
        'gemini',
        formatted.code,
        formatted.statusCode,
        targetModel,
        formatted.retryAfterSeconds
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  public async testConnection(customModel?: string): Promise<{ success: boolean; latencyMs: number; model: string; error?: string }> {
    const targetModel = this.resolveRequestModel(customModel);
    const aiClient = this.syncClientFromConfig();

    if (!aiClient || !this.isConfigured) {
      return {
        success: false,
        latencyMs: 0,
        model: targetModel,
        error: 'GEMINI_API_KEY is not configured.',
      };
    }

    const startTime = Date.now();
    try {
      const res = await this.generateResponse({
        model: targetModel,
        systemPrompt: 'Respond with exactly one word: ping',
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 16,
        temperature: 0.1,
      });

      this.lastError = undefined;

      return {
        success: true,
        latencyMs: Date.now() - startTime,
        model: res.model,
      };
    } catch (err: any) {
      const formatted = formatCleanProviderError(err);
      this.lastError = formatted.cleanMessage;
      return {
        success: false,
        latencyMs: Date.now() - startTime,
        model: targetModel,
        error: formatted.cleanMessage,
      };
    }
  }
}
