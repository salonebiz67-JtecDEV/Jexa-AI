import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { validateModelForRole } from '../../shared/types/provider';
import { LocalConfigManager } from '../../shared/config/local-config';
import { assembleConversationContext } from '../../ai/brain/context-handler';
import { resolveGeminiPrebuiltVoiceName } from '../utils/pcmAudio';
import { LocalErrorLog } from './localErrorLog';
import { LocalUsageTracker } from './localUsageTracker';
import { initVariablesStorage } from './variablesStorage';

export type LiveTransportMode = 'direct_gemini';

export interface LiveSessionStartOptions {
  conversationId?: string | null;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  personaId?: string;
  voiceId?: string;
  model?: string;
  userContext?: Record<string, any>;
}

export interface LiveUsageSnapshot {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface LiveClientError {
  code: string;
  statusCode: number;
  message: string;
  recoverable: boolean;
}

export interface LiveClientCallbacks {
  onConnecting?: (info: { model: string; transport: LiveTransportMode }) => void;
  onReady?: (info: { model: string; transport: LiveTransportMode; latencyMs: number }) => void;
  onAudioChunk?: (base64Pcm: string, mimeType: string) => void;
  onInputTranscription?: (text: string, finished: boolean) => void;
  onOutputTranscription?: (text: string, finished: boolean) => void;
  onInterrupted?: () => void;
  onTurnComplete?: (usage?: LiveUsageSnapshot) => void;
  onUsage?: (usage: LiveUsageSnapshot) => void;
  onGoAway?: (timeLeft?: string) => void;
  onError?: (err: LiveClientError) => void;
  onClose?: (detail?: { code?: number; reason?: string; unexpected: boolean }) => void;
}

export function buildDirectLiveConnectConfig(options: LiveSessionStartOptions): {
  model: string;
  systemInstruction: string;
  voiceName: string;
  config: Record<string, any>;
} {
  const liveCheck = validateModelForRole(options.model, 'live');
  if (!liveCheck.valid) {
    throw new Error(liveCheck.error || 'Choose a valid Gemini Live model in Settings.');
  }
  const targetModel = liveCheck.cleaned;
  const prepared = assembleConversationContext({
    currentMessage: '[Live voice conversation started]',
    history: Array.isArray(options.history) ? options.history.slice(-16) : [],
    isVoiceMode: true,
    compactLive: true,
    includeTools: false,
    isStandaloneOnDevice: true,
    userContext: options.userContext,
  });

  const historySeedText =
    prepared.formattedMessages.length > 1
      ? '\n\n[RECENT CONVERSATION CONTEXT]\n' +
        prepared.formattedMessages
          .slice(0, -1)
          .map((m) => `${m.role === 'user' ? 'User' : 'Jexa'}: ${m.content.slice(0, 260)}`)
          .join('\n')
      : '';

  const systemInstruction = `${prepared.systemPrompt}${historySeedText}`.trim();
  const voiceName = resolveGeminiPrebuiltVoiceName(options.voiceId);

  return {
    model: targetModel,
    systemInstruction,
    voiceName,
    config: {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

export interface ExtractedLiveServerEvents {
  setupComplete: boolean;
  interrupted: boolean;
  turnComplete: boolean;
  inputTranscription?: { text: string; finished: boolean };
  outputTranscription?: { text: string; finished: boolean };
  audioChunks: Array<{ data: string; mimeType: string }>;
  usageMetadata?: LiveUsageSnapshot;
  goAwayTimeLeft?: string;
}

export function extractLiveServerEvents(serverMsg: LiveServerMessage): ExtractedLiveServerEvents {
  const result: ExtractedLiveServerEvents = {
    setupComplete: Boolean(serverMsg?.setupComplete),
    interrupted: false,
    turnComplete: false,
    audioChunks: [],
  };

  const sc = serverMsg?.serverContent;
  if (sc) {
    if (sc.interrupted) {
      result.interrupted = true;
    }

    const interimInput = (sc as any).interimInputTranscription?.text;
    if (typeof interimInput === 'string' && interimInput.trim()) {
      result.inputTranscription = { text: interimInput, finished: false };
    }
    if (sc.inputTranscription?.text) {
      result.inputTranscription = {
        text: sc.inputTranscription.text,
        finished: Boolean(sc.inputTranscription.finished),
      };
    }

    if (sc.outputTranscription?.text) {
      result.outputTranscription = {
        text: sc.outputTranscription.text,
        finished: Boolean(sc.outputTranscription.finished),
      };
    }

    const parts = sc.modelTurn?.parts || [];
    for (const part of parts) {
      const inlineData = part.inlineData;
      if (inlineData?.data && (!inlineData.mimeType || inlineData.mimeType.startsWith('audio/'))) {
        result.audioChunks.push({
          data: inlineData.data,
          mimeType: inlineData.mimeType || 'audio/pcm;rate=24000',
        });
      } else if (part.text && !result.outputTranscription) {
        result.outputTranscription = { text: part.text, finished: false };
      }
    }

    if (sc.turnComplete) {
      result.turnComplete = true;
    }
  }

  const um = serverMsg?.usageMetadata as any;
  if (um && (typeof um.promptTokenCount === 'number' || typeof um.totalTokenCount === 'number')) {
    result.usageMetadata = {
      promptTokenCount: typeof um.promptTokenCount === 'number' ? um.promptTokenCount : undefined,
      candidatesTokenCount:
        typeof um.responseTokenCount === 'number'
          ? um.responseTokenCount
          : typeof um.candidatesTokenCount === 'number'
          ? um.candidatesTokenCount
          : undefined,
      totalTokenCount: typeof um.totalTokenCount === 'number' ? um.totalTokenCount : undefined,
    };
  }

  if (serverMsg?.goAway) {
    result.goAwayTimeLeft = serverMsg.goAway.timeLeft;
  }

  return result;
}

export function mapDirectLiveError(err: any, model: string): LiveClientError {
  const raw = String(err?.message || err || '');
  const status = Number(err?.status || err?.statusCode || 0);

  if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return {
      code: 'QUOTA_EXHAUSTED',
      statusCode: 429,
      message: `Gemini Live (${model}) quota exhausted. Try again shortly.`,
      recoverable: false,
    };
  }
  if (status === 401 || status === 403 || /API_KEY_INVALID|401|403|unauthorized|permission/i.test(raw)) {
    return {
      code: 'AUTHENTICATION_ERROR',
      statusCode: 401,
      message: 'Gemini authentication failed. Check GEMINI_API_KEY in Variables.',
      recoverable: false,
    };
  }
  if (status === 404 || /404|not found|bidiGenerateContent/i.test(raw)) {
    return {
      code: 'MODEL_NOT_FOUND',
      statusCode: 404,
      message: `Gemini Live model '${model}' is unavailable.`,
      recoverable: false,
    };
  }
  if (status === 400 && /NOT_CONFIGURED|MISSING_CREDENTIALS/i.test(raw)) {
    return {
      code: 'NOT_CONFIGURED',
      statusCode: 400,
      message: raw,
      recoverable: false,
    };
  }

  return {
    code: err?.code || 'LIVE_CONNECTION_ERROR',
    statusCode: status || 502,
    message: raw || 'Live voice connection dropped.',
    recoverable: true,
  };
}

export class GeminiLiveClient {
  private callbacks: LiveClientCallbacks;
  private directSession: any = null;
  private readonly transport: LiveTransportMode = 'direct_gemini';
  private model = '';
  private manuallyClosed = false;
  private readySignaled = false;
  private startedAt = 0;

  constructor(callbacks: LiveClientCallbacks) {
    this.callbacks = callbacks;
  }

  public getActiveTransport(): LiveTransportMode {
    return this.transport;
  }

  public getActiveModel(): string {
    return this.model;
  }

  public async connect(options: LiveSessionStartOptions): Promise<void> {
    this.manuallyClosed = false;
    this.readySignaled = false;
    this.startedAt = Date.now();

    const liveCheck = validateModelForRole(options.model, 'live');
    if (!liveCheck.valid) {
      const err: LiveClientError = {
        code: liveCheck.code || 'MODEL_NOT_SELECTED',
        statusCode: 400,
        message: liveCheck.error || 'Select a Gemini Live model in Settings.',
        recoverable: false,
      };
      this.callbacks.onError?.(err);
      throw new Error(err.message);
    }
    this.model = liveCheck.cleaned;

    await this.connectDirectGeminiLive(options);
  }

  private async connectDirectGeminiLive(options: LiveSessionStartOptions): Promise<void> {
    await initVariablesStorage();
    const cfg = LocalConfigManager.getGeminiConfig();
    const apiKey = (cfg.voiceApiKey || cfg.apiKey || '').trim();
    const targetModel = this.model;

    if (!apiKey) {
      const err: LiveClientError = {
        code: 'NOT_CONFIGURED',
        statusCode: 400,
        message: 'GEMINI_API_KEY is not set in Variables. Add your Gemini API key in Variables to use Live Voice.',
        recoverable: false,
      };
      this.callbacks.onError?.(err);
      throw new Error(err.message);
    }

    this.callbacks.onConnecting?.({ model: targetModel, transport: 'direct_gemini' });

    const { config } = buildDirectLiveConnectConfig(options);

    try {
      const ai = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
      });

      const session = await ai.live.connect({
        model: targetModel,
        config,
        callbacks: {
          onopen: () => {
            if (!this.readySignaled && !this.manuallyClosed) {
              this.readySignaled = true;
              this.callbacks.onReady?.({
                model: targetModel,
                transport: 'direct_gemini',
                latencyMs: Date.now() - this.startedAt,
              });
            }
          },
          onmessage: (serverMsg: LiveServerMessage) => {
            if (this.manuallyClosed) return;
            const extracted = extractLiveServerEvents(serverMsg);

            if (extracted.setupComplete && !this.readySignaled) {
              this.readySignaled = true;
              this.callbacks.onReady?.({
                model: targetModel,
                transport: 'direct_gemini',
                latencyMs: Date.now() - this.startedAt,
              });
            }

            if (extracted.interrupted) {
              this.callbacks.onInterrupted?.();
            }

            if (extracted.inputTranscription) {
              this.callbacks.onInputTranscription?.(
                extracted.inputTranscription.text,
                extracted.inputTranscription.finished
              );
            }

            if (extracted.outputTranscription) {
              this.callbacks.onOutputTranscription?.(
                extracted.outputTranscription.text,
                extracted.outputTranscription.finished
              );
            }

            for (const chunk of extracted.audioChunks) {
              this.callbacks.onAudioChunk?.(chunk.data, chunk.mimeType);
            }

            if (extracted.usageMetadata) {
              const um = extracted.usageMetadata;
              LocalUsageTracker.recordAICall({
                provider: 'gemini',
                model: targetModel,
                purpose: 'live_voice',
                promptTokens: um.promptTokenCount ?? 0,
                completionTokens: um.candidatesTokenCount ?? 0,
                totalTokens:
                  um.totalTokenCount ?? (um.promptTokenCount ?? 0) + (um.candidatesTokenCount ?? 0),
                usageStatus: 'VERIFIED',
                durationMs: Date.now() - this.startedAt,
                status: 'ok',
              });
              this.callbacks.onUsage?.(um);
            }

            if (extracted.turnComplete) {
              this.callbacks.onTurnComplete?.(extracted.usageMetadata);
            }

            if (extracted.goAwayTimeLeft) {
              this.callbacks.onGoAway?.(extracted.goAwayTimeLeft);
            }
          },
          onerror: (errEvent: any) => {
            if (this.manuallyClosed) return;
            const mapped = mapDirectLiveError(errEvent?.error || errEvent, targetModel);
            LocalErrorLog.record({
              source: 'live_voice',
              model: targetModel,
              code: mapped.code,
              statusCode: mapped.statusCode,
              message: mapped.message,
            });
            LocalUsageTracker.recordAICall({
              provider: 'gemini',
              model: targetModel,
              purpose: 'live_voice',
              usageStatus: 'UNKNOWN',
              durationMs: Date.now() - this.startedAt,
              status: mapped.statusCode === 429 ? 'rate_limited' : 'error',
              errorStatusCode: mapped.statusCode,
              errorCode: mapped.code,
              errorMessage: mapped.message,
            });
            this.callbacks.onError?.(mapped);
          },
          onclose: (ev: any) => {
            this.directSession = null;
            this.callbacks.onClose?.({
              code: ev?.code,
              reason: ev?.reason,
              unexpected: !this.manuallyClosed,
            });
          },
        },
      });

      if (this.manuallyClosed) {
        try {
          session.close();
        } catch {
          // ignore
        }
        return;
      }

      this.directSession = session;
      if (!this.readySignaled) {
        this.readySignaled = true;
        this.callbacks.onReady?.({
          model: targetModel,
          transport: 'direct_gemini',
          latencyMs: Date.now() - this.startedAt,
        });
      }
    } catch (err: any) {
      const mapped = mapDirectLiveError(err, targetModel);
      LocalErrorLog.record({
        source: 'live_voice',
        model: targetModel,
        code: mapped.code,
        statusCode: mapped.statusCode,
        message: mapped.message,
      });
      LocalUsageTracker.recordAICall({
        provider: 'gemini',
        model: targetModel,
        purpose: 'live_voice',
        usageStatus: 'UNKNOWN',
        durationMs: Date.now() - this.startedAt,
        status: mapped.statusCode === 429 ? 'rate_limited' : 'error',
        errorStatusCode: mapped.statusCode,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      });
      this.callbacks.onError?.(mapped);
      throw new Error(mapped.message);
    }
  }

  public sendAudioChunk(base64Pcm16: string, mimeType = 'audio/pcm;rate=16000'): void {
    if (this.manuallyClosed || !base64Pcm16) return;

    if (this.directSession) {
      try {
        this.directSession.sendRealtimeInput({
          audio: {
            data: base64Pcm16,
            mimeType,
          },
        });
      } catch {
        // ignore send errors on closing session
      }
    }
  }

  public sendAudioStreamEnd(): void {
    if (this.manuallyClosed) return;

    if (this.directSession) {
      try {
        this.directSession.sendRealtimeInput({ audioStreamEnd: true });
      } catch {
        // ignore
      }
    }
  }

  public sendInterrupt(): void {
    if (this.manuallyClosed) return;
    this.sendAudioStreamEnd();
  }

  public close(): void {
    this.manuallyClosed = true;

    if (this.directSession) {
      try {
        this.directSession.close();
      } catch {
        // ignore
      }
      this.directSession = null;
    }
  }
}
