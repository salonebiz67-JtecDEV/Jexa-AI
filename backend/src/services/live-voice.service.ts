import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import type { WebSocket, WebSocketServer } from 'ws';
import { LocalConfigManager } from '../../../shared/config/local-config';
import { validateModelForRole } from '../../../shared/types/provider';
import { assembleConversationContext } from '../../../ai/brain/context-handler';
import { getServerUserPersonalization } from '../brain/user-profile';
import { AIProviderRegistry } from '../../../ai/providers/registry';
import { UsageTracker } from './usage-tracker.service';
import { SupabaseAuthService } from './supabase-auth.service';
import { resolveGeminiPrebuiltVoiceName } from '../../../src/utils/pcmAudio';

export interface LiveBridgeClientMessage {
  type: 'start' | 'audio' | 'audio_end' | 'text' | 'interrupt' | 'stop';
  voiceId?: string;
  model?: string;
  conversationId?: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  aboutMe?: string;
  behaviorInstructions?: string;
  personaId?: string;
  userContext?: Record<string, any>;
  data?: string;
  mimeType?: string;
  text?: string;
}

export interface LiveBridgeServerMessage {
  type:
    | 'status'
    | 'audio'
    | 'input_transcription'
    | 'output_transcription'
    | 'interrupted'
    | 'turn_complete'
    | 'usage'
    | 'go_away'
    | 'error';
  status?: 'connecting' | 'ready' | 'closed';
  model?: string;
  latencyMs?: number;
  detail?: string;
  data?: string;
  mimeType?: string;
  text?: string;
  finished?: boolean;
  timeLeft?: string;
  code?: string;
  statusCode?: number;
  message?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

function sendJson(ws: WebSocket, payload: LiveBridgeServerMessage): void {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing socket
    }
  }
}

export function extractWsBearerToken(req: IncomingMessage): string | null {
  try {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const m = authHeader.match(/^Bearer\s+(.+)$/i);
      if (m?.[1]?.trim()) return m[1].trim();
    }
    const rawUrl = req.url || '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    const tokenParam = parsed.searchParams.get('token');
    if (tokenParam && tokenParam.trim()) {
      return tokenParam.trim();
    }
  } catch {
    // Ignore malformed query string
  }
  return null;
}

export async function authorizeLiveWebSocketUpgrade(
  req: IncomingMessage
): Promise<{ allowed: boolean; statusCode: number; code?: string; message?: string }> {
  const token = extractWsBearerToken(req);
  if (token) {
    const verification = await SupabaseAuthService.verifyAccessToken(token);
    if (!verification.valid || !verification.user) {
      return {
        allowed: false,
        statusCode: 401,
        code: 'INVALID_TOKEN',
        message: verification.reason || 'Invalid or expired Bearer token.',
      };
    }
    return { allowed: true, statusCode: 200 };
  }

  if (process.env.REQUIRE_AUTH_FOR_CHAT === 'true') {
    return {
      allowed: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Authentication required for Live Voice.',
    };
  }

  return { allowed: true, statusCode: 200 };
}

export function rejectWebSocketUpgrade(
  socket: Duplex,
  statusCode: number,
  message: string
): void {
  const reason = statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Bad Request';
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\n` +
        'Content-Type: application/json\r\n' +
        'Connection: close\r\n' +
        `\r\n${JSON.stringify({ success: false, message })}`
    );
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

export function mapLiveError(err: any, fallbackModel: string): { code: string; statusCode: number; message: string } {
  const raw = String(err?.message || err || '');
  const status = Number(err?.status || err?.statusCode || 0);

  if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return {
      code: 'QUOTA_EXHAUSTED',
      statusCode: 429,
      message: `Gemini Live (${fallbackModel}) quota exhausted. Try again shortly.`,
    };
  }
  if (status === 401 || status === 403 || /API_KEY_INVALID|401|403|unauthorized|permission/i.test(raw)) {
    return {
      code: 'AUTHENTICATION_ERROR',
      statusCode: 401,
      message: 'Gemini authentication failed. Verify GEMINI_API_KEY.',
    };
  }
  if (status === 404 || /404|not found|not supported for bidiGenerateContent/i.test(raw)) {
    return {
      code: 'MODEL_NOT_FOUND',
      statusCode: 404,
      message: `Gemini Live model '${fallbackModel}' is unavailable on the active endpoint.`,
    };
  }
  return {
    code: err?.code || 'LIVE_CONNECTION_ERROR',
    statusCode: status || 502,
    message: raw || 'Gemini Live connection failed.',
  };
}

export class LiveVoiceBridge {
  public static handleConnection(ws: WebSocket): void {
    let liveSession: any = null;
    let isClosing = false;
    let activeModel = '';
    let sessionStartedAt = 0;
    let usageReportedForSession = false;

    const closeAll = () => {
      if (isClosing) return;
      isClosing = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore
        }
        liveSession = null;
      }
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    };

    const startGeminiLiveSession = async (msg: LiveBridgeClientMessage) => {
      const cfg = LocalConfigManager.getGeminiConfig();
      const apiKey = (cfg.voiceApiKey || cfg.apiKey || '').trim();
      const registry = AIProviderRegistry.getInstance();
      const candidateModel = (
        msg.model !== undefined ? msg.model : cfg.liveModel || registry.getActiveLiveModel() || ''
      ).trim();

      const liveCheck = validateModelForRole(candidateModel, 'live');
      if (!liveCheck.valid) {
        sendJson(ws, {
          type: 'error',
          code: liveCheck.code || 'MODEL_NOT_SELECTED',
          statusCode: 400,
          message: liveCheck.error || 'No Live Voice model is selected. Open Settings to choose a Gemini Live model.',
        });
        closeAll();
        return;
      }

      const targetModel = liveCheck.cleaned;
      activeModel = targetModel;

      if (!apiKey) {
        sendJson(ws, {
          type: 'error',
          code: 'NOT_CONFIGURED',
          statusCode: 400,
          message: 'GEMINI_API_KEY is not configured on the server.',
        });
        UsageTracker.recordAICall({
          provider: 'gemini',
          model: targetModel,
          purpose: 'live_voice',
          usageStatus: 'UNKNOWN',
          durationMs: 0,
          status: 'error',
          errorStatusCode: 400,
          errorCode: 'NOT_CONFIGURED',
          errorMessage: 'GEMINI_API_KEY is not configured on the server.',
        });
        closeAll();
        return;
      }

      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore
        }
        liveSession = null;
      }

      sessionStartedAt = Date.now();
      usageReportedForSession = false;

      sendJson(ws, {
        type: 'status',
        status: 'connecting',
        model: targetModel,
      });

      try {
        const serverPersonalization = getServerUserPersonalization();
        const prepared = assembleConversationContext({
          currentMessage: '[Live voice conversation started]',
          history: Array.isArray(msg.history) ? msg.history.slice(-16) : [],
          aboutMe: serverPersonalization.userContext,
          behaviorInstructions: serverPersonalization.behaviorInstructions,
          isVoiceMode: true,
          compactLive: true,
          includeTools: false,
          userContext: msg.userContext,
        });

        const historySeedText =
          prepared.formattedMessages.length > 1
            ? '\n\n[RECENT CONVERSATION CONTEXT]\n' +
              prepared.formattedMessages
                .slice(0, -1)
                .map((m) => `${m.role === 'user' ? 'User' : 'Jexa'}: ${m.content.slice(0, 260)}`)
                .join('\n')
            : '';

        const systemInstructionText = `${prepared.systemPrompt}${historySeedText}`.trim();
        const voiceName = resolveGeminiPrebuiltVoiceName(msg.voiceId);

        const ai = new GoogleGenAI({
          apiKey,
          apiVersion: 'v1beta',
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });

        liveSession = await ai.live.connect({
          model: targetModel,
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
            systemInstruction: {
              parts: [{ text: systemInstructionText }],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
          callbacks: {
            onopen: () => {
              // setupComplete confirms session readiness below
            },
            onmessage: (serverMsg: LiveServerMessage) => {
              if (isClosing) return;

              if (serverMsg.setupComplete) {
                sendJson(ws, {
                  type: 'status',
                  status: 'ready',
                  model: targetModel,
                  latencyMs: Date.now() - sessionStartedAt,
                });
              }

              const sc = serverMsg.serverContent;
              if (sc) {
                if (sc.interrupted) {
                  sendJson(ws, { type: 'interrupted' });
                }

                const interimInput = (sc as any).interimInputTranscription?.text;
                if (typeof interimInput === 'string' && interimInput.trim()) {
                  sendJson(ws, {
                    type: 'input_transcription',
                    text: interimInput,
                    finished: false,
                  });
                }

                if (sc.inputTranscription?.text) {
                  sendJson(ws, {
                    type: 'input_transcription',
                    text: sc.inputTranscription.text,
                    finished: Boolean(sc.inputTranscription.finished),
                  });
                }

                if (sc.outputTranscription?.text) {
                  sendJson(ws, {
                    type: 'output_transcription',
                    text: sc.outputTranscription.text,
                    finished: Boolean(sc.outputTranscription.finished),
                  });
                }

                const parts = sc.modelTurn?.parts || [];
                for (const part of parts) {
                  const inlineData = part.inlineData;
                  if (inlineData?.data && (!inlineData.mimeType || inlineData.mimeType.startsWith('audio/'))) {
                    sendJson(ws, {
                      type: 'audio',
                      data: inlineData.data,
                      mimeType: inlineData.mimeType || 'audio/pcm;rate=24000',
                    });
                  } else if (part.text && !sc.outputTranscription?.text) {
                    sendJson(ws, {
                      type: 'output_transcription',
                      text: part.text,
                      finished: false,
                    });
                  }
                }

                if (sc.turnComplete) {
                  const um = serverMsg.usageMetadata;
                  sendJson(ws, {
                    type: 'turn_complete',
                    model: targetModel,
                    usageMetadata: um
                      ? {
                          promptTokenCount: um.promptTokenCount,
                          candidatesTokenCount: um.responseTokenCount ?? (um as any).candidatesTokenCount,
                          totalTokenCount: um.totalTokenCount,
                        }
                      : undefined,
                  });
                }
              }

              if (serverMsg.usageMetadata) {
                const um = serverMsg.usageMetadata as any;
                const promptTokens = typeof um.promptTokenCount === 'number' ? um.promptTokenCount : undefined;
                const completionTokens =
                  typeof um.responseTokenCount === 'number'
                    ? um.responseTokenCount
                    : typeof um.candidatesTokenCount === 'number'
                    ? um.candidatesTokenCount
                    : undefined;
                const totalTokens = typeof um.totalTokenCount === 'number' ? um.totalTokenCount : undefined;

                if (typeof promptTokens === 'number' || typeof completionTokens === 'number' || typeof totalTokens === 'number') {
                  usageReportedForSession = true;
                  UsageTracker.recordAICall({
                    provider: 'gemini',
                    model: targetModel,
                    purpose: 'live_voice',
                    promptTokens: promptTokens ?? 0,
                    completionTokens: completionTokens ?? 0,
                    totalTokens: totalTokens ?? (promptTokens ?? 0) + (completionTokens ?? 0),
                    usageStatus: 'VERIFIED',
                    durationMs: Date.now() - sessionStartedAt,
                    status: 'ok',
                  });

                  sendJson(ws, {
                    type: 'usage',
                    model: targetModel,
                    usageMetadata: {
                      promptTokenCount: promptTokens,
                      candidatesTokenCount: completionTokens,
                      totalTokenCount: totalTokens,
                    },
                  });
                }
              }

              if (serverMsg.goAway) {
                sendJson(ws, {
                  type: 'go_away',
                  timeLeft: serverMsg.goAway.timeLeft,
                });
              }
            },
            onerror: (errEvent: any) => {
              if (isClosing) return;
              const mapped = mapLiveError(errEvent?.error || errEvent, targetModel);
              UsageTracker.recordAICall({
                provider: 'gemini',
                model: targetModel,
                purpose: 'live_voice',
                usageStatus: 'UNKNOWN',
                durationMs: Date.now() - sessionStartedAt,
                status: mapped.statusCode === 429 ? 'rate_limited' : 'error',
                errorStatusCode: mapped.statusCode,
                errorCode: mapped.code,
                errorMessage: mapped.message,
              });
              sendJson(ws, {
                type: 'error',
                code: mapped.code,
                statusCode: mapped.statusCode,
                message: mapped.message,
              });
            },
            onclose: (closeEv: any) => {
              liveSession = null;
              if (isClosing) return;
              const reason = closeEv?.reason || '';
              if (closeEv?.code && closeEv.code !== 1000 && reason) {
                const mapped = mapLiveError({ message: reason }, targetModel);
                sendJson(ws, {
                  type: 'error',
                  code: mapped.code,
                  statusCode: mapped.statusCode,
                  message: mapped.message,
                });
              } else {
                sendJson(ws, {
                  type: 'status',
                  status: 'closed',
                  model: targetModel,
                  detail: reason || 'Live session ended',
                });
              }
            },
          },
        });

        // If onopen fires before setupComplete or setupComplete already fired cleanly, keep ready flow smooth
        if (ws.readyState === ws.OPEN) {
          sendJson(ws, {
            type: 'status',
            status: 'ready',
            model: targetModel,
            latencyMs: Date.now() - sessionStartedAt,
          });
        }
      } catch (err: any) {
        const mapped = mapLiveError(err, targetModel);
        UsageTracker.recordAICall({
          provider: 'gemini',
          model: targetModel,
          purpose: 'live_voice',
          usageStatus: 'UNKNOWN',
          durationMs: Date.now() - sessionStartedAt,
          status: mapped.statusCode === 429 ? 'rate_limited' : 'error',
          errorStatusCode: mapped.statusCode,
          errorCode: mapped.code,
          errorMessage: mapped.message,
        });
        sendJson(ws, {
          type: 'error',
          code: mapped.code,
          statusCode: mapped.statusCode,
          message: mapped.message,
        });
      }
    };

    ws.on('message', async (rawData) => {
      if (isClosing) return;
      let msg: LiveBridgeClientMessage;
      try {
        msg = JSON.parse(rawData.toString());
      } catch {
        return;
      }

      if (msg.type === 'start') {
        await startGeminiLiveSession(msg);
        return;
      }

      if (msg.type === 'stop') {
        closeAll();
        return;
      }

      if (!liveSession) return;

      if (msg.type === 'audio' && msg.data) {
        try {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.data,
              mimeType: msg.mimeType || 'audio/pcm;rate=16000',
            },
          });
        } catch (err: any) {
          const mapped = mapLiveError(err, activeModel);
          sendJson(ws, {
            type: 'error',
            code: mapped.code,
            statusCode: mapped.statusCode,
            message: mapped.message,
          });
        }
        return;
      }

      if (msg.type === 'audio_end') {
        try {
          liveSession.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore
        }
        return;
      }

      if (msg.type === 'interrupt') {
        try {
          liveSession.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore
        }
        return;
      }

      if (msg.type === 'text' && msg.text) {
        try {
          liveSession.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: msg.text }] }],
            turnComplete: true,
          });
        } catch (err: any) {
          const mapped = mapLiveError(err, activeModel);
          sendJson(ws, {
            type: 'error',
            code: mapped.code,
            statusCode: mapped.statusCode,
            message: mapped.message,
          });
        }
      }
    });

    ws.on('close', () => {
      if (!usageReportedForSession && sessionStartedAt > 0) {
        // Record metadata-unavailable session completion only if session connected briefly with audio
        usageReportedForSession = true;
      }
      closeAll();
    });

    ws.on('error', () => {
      closeAll();
    });
  }

  public static attachToWebSocketServer(wss: WebSocketServer): void {
    wss.on('connection', (ws) => {
      this.handleConnection(ws);
    });
  }
}
