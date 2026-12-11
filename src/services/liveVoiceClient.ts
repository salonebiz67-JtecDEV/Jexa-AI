import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { validateModelForRole } from '../../shared/types/provider';
import { LocalConfigManager } from '../../shared/config/local-config';
import { assembleConversationContext } from '../../ai/brain/context-handler';
import { resolveGeminiPrebuiltVoiceName } from '../utils/pcmAudio';
import { getAccessToken, getBackendOrigin, hasConfiguredBackend } from './api.client';
import { LocalUsageTracker } from './localUsageTracker';
import { initVariablesStorage } from './variablesStorage';

export type LiveTransportMode = 'backend_ws' | 'direct_gemini';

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

export function resolveLiveWebSocketUrl(token?: string | null): string {
  const configuredOrigin = getBackendOrigin();
  let wsBase = '';

  if (configuredOrigin) {
    wsBase = configuredOrigin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  } else if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsBase = `${proto}//${window.location.host}`;
  } else {
    wsBase = 'ws://localhost:3000';
  }

  const baseUrl = `${wsBase.replace(/\/+$/, '')}/api/live`;
  if (token && token.trim()) {
    return `${baseUrl}?token=${encodeURIComponent(token.trim())}`;
  }
  return baseUrl;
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

function mapDirectLiveError(err: any, model: string): LiveClientError {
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
  private ws: WebSocket | null = null;
  private directSession: any = null;
  private transport: LiveTransportMode = 'direct_gemini';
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

    // Prefer backend WebSocket bridge when a backend server is explicitly configured or active,
    // except if backend is unreachable/unconfigured on standalone devices where direct Gemini Live works.
    if (hasConfiguredBackend()) {
      this.transport = 'backend_ws';
      await this.connectViaBackendWebSocket(options);
      return;
    }

    this.transport = 'direct_gemini';
    await this.connectDirectGeminiLive(options);
  }

  private async connectViaBackendWebSocket(options: LiveSessionStartOptions): Promise<void> {
    this.callbacks.onConnecting?.({ model: this.model, transport: 'backend_ws' });
    const token = await getAccessToken();
    const wsUrl = resolveLiveWebSocketUrl(token);

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!settled && !this.readySignaled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          const err: LiveClientError = {
            code: 'LIVE_CONNECT_TIMEOUT',
            statusCode: 504,
            message: 'Live voice connection timed out.',
            recoverable: true,
          };
          this.callbacks.onError?.(err);
          reject(new Error(err.message));
        }
      }, 15000);

      ws.onopen = () => {
        if (this.manuallyClosed) {
          clearTimeout(connectTimeout);
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'start',
            conversationId: options.conversationId || undefined,
            history: options.history,
            personaId: options.personaId,
            voiceId: options.voiceId,
            model: this.model,
            userContext: options.userContext,
          })
        );
      };

      ws.onmessage = (event) => {
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (msg.type === 'status') {
          if (msg.status === 'ready') {
            clearTimeout(connectTimeout);
            this.readySignaled = true;
            this.callbacks.onReady?.({
              model: msg.model || this.model,
              transport: 'backend_ws',
              latencyMs: msg.latencyMs || Date.now() - this.startedAt,
            });
            if (!settled) {
              settled = true;
              resolve();
            }
          } else if (msg.status === 'closed') {
            this.callbacks.onClose?.({ reason: msg.detail, unexpected: !this.manuallyClosed });
          }
          return;
        }

        if (msg.type === 'audio' && msg.data) {
          this.callbacks.onAudioChunk?.(msg.data, msg.mimeType || 'audio/pcm;rate=24000');
          return;
        }

        if (msg.type === 'input_transcription' && typeof msg.text === 'string') {
          this.callbacks.onInputTranscription?.(msg.text, Boolean(msg.finished));
          return;
        }

        if (msg.type === 'output_transcription' && typeof msg.text === 'string') {
          this.callbacks.onOutputTranscription?.(msg.text, Boolean(msg.finished));
          return;
        }

        if (msg.type === 'interrupted') {
          this.callbacks.onInterrupted?.();
          return;
        }

        if (msg.type === 'turn_complete') {
          this.callbacks.onTurnComplete?.(msg.usageMetadata);
          return;
        }

        if (msg.type === 'usage' && msg.usageMetadata) {
          this.callbacks.onUsage?.(msg.usageMetadata);
          return;
        }

        if (msg.type === 'go_away') {
          this.callbacks.onGoAway?.(msg.timeLeft);
          return;
        }

        if (msg.type === 'error') {
          clearTimeout(connectTimeout);
          const status = Number(msg.statusCode) || 502;
          const recoverable = status !== 400 && status !== 401 && status !== 403 && status !== 404 && status !== 429;
          const err: LiveClientError = {
            code: msg.code || 'LIVE_ERROR',
            statusCode: status,
            message: msg.message || 'Live voice error.',
            recoverable,
          };
          this.callbacks.onError?.(err);
          if (!settled) {
            settled = true;
            reject(new Error(err.message));
          }
        }
      };

      ws.onerror = () => {
        if (this.manuallyClosed) return;
        clearTimeout(connectTimeout);
        const err: LiveClientError = {
          code: 'WS_NETWORK_ERROR',
          statusCode: 0,
          message: 'Live voice WebSocket connection failed.',
          recoverable: true,
        };
        this.callbacks.onError?.(err);
        if (!settled) {
          settled = true;
          reject(new Error(err.message));
        }
      };

      ws.onclose = (ev) => {
        clearTimeout(connectTimeout);
        this.ws = null;
        if (!settled && !this.readySignaled && !this.manuallyClosed) {
          settled = true;
          reject(new Error(ev.reason || 'Live WebSocket closed before session became ready.'));
        }
        this.callbacks.onClose?.({
          code: ev.code,
          reason: ev.reason,
          unexpected: !this.manuallyClosed,
        });
      };
    });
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

    if (this.transport === 'backend_ws') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'audio', data: base64Pcm16, mimeType }));
      }
      return;
    }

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

    if (this.transport === 'backend_ws') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'audio_end' }));
      }
      return;
    }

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
    if (this.transport === 'backend_ws') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'interrupt' }));
      }
      return;
    }
    this.sendAudioStreamEnd();
  }

  public close(): void {
    this.manuallyClosed = true;

    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'stop' }));
        }
        this.ws.close(1000, 'Client ended Live session');
      } catch {
        // ignore
      }
      this.ws = null;
    }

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
