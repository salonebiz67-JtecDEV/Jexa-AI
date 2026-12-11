import {
  SendMessagePayload,
  ChatResponsePayload,
  BrainProfile,
  ProviderStatus,
  VoiceSynthesisRequest,
  VoiceSynthesisResponse,
  TextProviderType,
  VoiceProviderType,
  VoiceHealthResponse,
  ProviderHealthStatus,
  AIActivityStatus,
  WebSearchResultItem,
} from '../../shared/types';
import { saveModelSelection } from '../../shared/config/model-selection';
import { ClientToolsService } from './clientTools.service';
import { localChatDb } from './localChatDb';
import { LocalGeminiError, LocalGeminiService } from './localGemini.service';

export interface ProviderTestResult {
  success: boolean;
  provider: string;
  model?: string;
  voiceId?: string;
  latencyMs?: number;
  message?: string;
  code?: string;
  status?: ProviderHealthStatus;
  error?: string;
  audioUrl?: string;
}

export interface ToolTestResult {
  success: boolean;
  toolName: string;
  durationMs: number;
  message: string;
  error?: string;
  preview?: string;
}

export interface ProviderStatusSummary {
  text: {
    provider: string;
    model: string;
    backupModel?: string;
    backupEnabled?: boolean;
    configured: boolean;
    status?: ProviderHealthStatus;
    error?: string;
  };
  voice: {
    provider: string;
    model: string;
    liveModel?: string;
    configured: boolean;
    voiceId?: string;
    status?: ProviderHealthStatus;
    error?: string;
    lastSuccessfulTest?: {
      timestamp: string;
      latencyMs: number;
    };
  };
  availableText?: Array<{
    type: string;
    name: string;
    isConfigured: boolean;
    model: string;
    description?: string;
    status: ProviderHealthStatus;
    error?: string;
  }>;
  availableVoice?: Array<{
    type: string;
    name: string;
    isConfigured: boolean;
    model: string;
    voiceId?: string;
    description?: string;
    status: ProviderHealthStatus;
    error?: string;
    lastSuccessfulTest?: {
      timestamp: string;
      latencyMs: number;
    };
  }>;
}

export class ApiError extends Error {
  public status: number;
  public code?: string;
  public provider?: string;

  constructor(message: string, status: number, code?: string, provider?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.provider = provider;
  }
}

function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof LocalGeminiError) {
    const apiErr = new ApiError(err.message, err.status, err.code, err.provider);
    (apiErr as any).model = err.model;
    (apiErr as any).fallbackUsed = err.fallbackUsed;
    return apiErr;
  }
  const anyErr = err as any;
  const apiErr = new ApiError(
    anyErr?.message || 'Request failed.',
    typeof anyErr?.status === 'number' ? anyErr.status : 500,
    anyErr?.code,
    anyErr?.provider
  );
  if (anyErr?.model) (apiErr as any).model = anyErr.model;
  if (anyErr?.fallbackUsed !== undefined) (apiErr as any).fallbackUsed = anyErr.fallbackUsed;
  return apiErr;
}

export interface SendMessageStreamOptions {
  onStatusUpdate?: (
    status: AIActivityStatus,
    details?: {
      query?: string;
      sourcesCount?: number;
      error?: string;
      sources?: WebSearchResultItem[];
      searchStatus?: 'success' | 'failed' | 'missing_key' | 'unneeded' | 'no_results';
      searchTrigger?: 'manual' | 'automatic' | 'none';
      provider?: string;
      model?: string;
      fallbackUsed?: boolean;
    }
  ) => void;
  onChunk?: (chunk: string) => void;
  onComplete?: (response: ChatResponsePayload) => void;
  onError?: (error: Error) => void;
}

function buildCleanMessagePayload(payload: SendMessagePayload, stream: boolean): SendMessagePayload {
  return {
    message: typeof payload?.message === 'string' ? payload.message : '',
    messageId:
      typeof payload?.messageId === 'string' && payload.messageId.trim()
        ? payload.messageId.trim()
        : undefined,
    conversationId: typeof payload?.conversationId === 'string' ? payload.conversationId : undefined,
    personaId: typeof payload?.personaId === 'string' ? payload.personaId : undefined,
    textProvider: 'gemini',
    textModel: typeof payload?.textModel === 'string' ? payload.textModel : undefined,
    backupModel: typeof payload?.backupModel === 'string' ? payload.backupModel : undefined,
    backupEnabled: payload?.backupEnabled !== undefined ? Boolean(payload.backupEnabled) : undefined,
    history: Array.isArray(payload?.history) ? payload.history.slice(-40) : undefined,
    stream,
    isVoiceMode: Boolean(payload?.isVoiceMode),
    userContext: payload?.userContext,
  };
}

export const ApiClient = {
  // Chat (Direct Serverless Gemini Execution)
  async sendMessage(payload: SendMessagePayload): Promise<ChatResponsePayload> {
    const cleanPayload = buildCleanMessagePayload(payload, false);
    try {
      return await LocalGeminiService.sendMessage(cleanPayload);
    } catch (err) {
      throw toApiError(err);
    }
  },

  async sendMessageStream(
    payload: SendMessagePayload,
    options?: SendMessageStreamOptions
  ): Promise<ChatResponsePayload> {
    const cleanPayload = buildCleanMessagePayload(payload, true);
    try {
      return await LocalGeminiService.sendMessageStream(cleanPayload, {
        onStatusUpdate: (status, details) => {
          options?.onStatusUpdate?.(status as AIActivityStatus, details);
        },
        onChunk: options?.onChunk,
        onComplete: options?.onComplete,
      });
    } catch (err) {
      const apiErr = toApiError(err);
      options?.onError?.(apiErr);
      throw apiErr;
    }
  },

  async generateConversationTitle(userMessage: string, assistantMessage?: string): Promise<string> {
    return LocalGeminiService.generateConversationTitle(userMessage, assistantMessage);
  },

  // Voice Synthesis (Direct Gemini TTS)
  async synthesizeVoiceBlob(payload: VoiceSynthesisRequest): Promise<{
    blob: Blob;
    mimeType: string;
    model?: string;
    provider?: string;
  }> {
    const cleanPayload: VoiceSynthesisRequest = {
      text: typeof payload?.text === 'string' ? payload.text : '',
      voiceId: payload?.voiceId,
      provider: 'gemini',
      model: typeof payload?.model === 'string' ? payload.model : undefined,
      speed: payload?.speed,
      pitch: payload?.pitch,
    };

    try {
      return await LocalGeminiService.synthesizeSpeechBlob(cleanPayload);
    } catch (err) {
      throw toApiError(err);
    }
  },

  async requestVoiceSynthesis(payload: VoiceSynthesisRequest): Promise<VoiceSynthesisResponse> {
    const synth = await this.synthesizeVoiceBlob(payload);
    const objectUrl = URL.createObjectURL(synth.blob);
    return {
      audioUrl: objectUrl,
      format: 'audio/wav',
      isSimulated: false,
      message: 'Voice synthesized on device.',
      provider: 'gemini',
      model: synth.model,
    };
  },

  async synthesizeBinaryAudio(payload: VoiceSynthesisRequest): Promise<Blob> {
    const synth = await this.synthesizeVoiceBlob(payload);
    return synth.blob;
  },

  async getVoiceHealth(): Promise<VoiceHealthResponse> {
    const status = LocalGeminiService.getLocalProviderStatus();
    return {
      gemini: {
        configured: status.voiceProvider.isConfigured,
        provider: 'gemini',
        model: status.voiceProvider.model,
      },
    };
  },

  // Brain Profile & Providers (IndexedDB + Local Model Selection)
  async getBrainProfile(): Promise<{ profile: BrainProfile; providerStatus: ProviderStatus }> {
    const localData = LocalGeminiService.getLocalBrainProfile();
    const stored = await localChatDb.getBrainProfile(localData.profile.id);
    return {
      profile: stored ? { ...localData.profile, ...stored } : localData.profile,
      providerStatus: localData.providerStatus,
    };
  },

  async updateBrainProfile(updates: Partial<BrainProfile>): Promise<BrainProfile> {
    const { profile } = await this.getBrainProfile();
    const next: BrainProfile = {
      ...profile,
      ...updates,
      toneParameters: updates.toneParameters
        ? { ...profile.toneParameters, ...updates.toneParameters }
        : profile.toneParameters,
      voiceSettings: updates.voiceSettings
        ? { ...profile.voiceSettings, ...updates.voiceSettings }
        : profile.voiceSettings,
    };
    await localChatDb.saveBrainProfile(next);
    return next;
  },

  async getProviderStatus(): Promise<ProviderStatusSummary> {
    const st = LocalGeminiService.getLocalProviderStatus();
    return {
      text: {
        provider: st.textProvider.type,
        model: st.textProvider.model,
        backupModel: st.textProvider.backupModel,
        backupEnabled: st.textProvider.backupEnabled,
        configured: st.textProvider.isConfigured,
        status: st.textProvider.status,
        error: st.textProvider.lastError,
      },
      voice: {
        provider: st.voiceProvider.type,
        model: st.voiceProvider.model,
        liveModel: st.voiceProvider.liveModel,
        configured: st.voiceProvider.isConfigured,
        voiceId: st.voiceProvider.voiceId,
        status: st.voiceProvider.status,
        error: st.voiceProvider.lastError,
      },
      availableText: st.availableTextProviders,
      availableVoice: st.availableVoiceProviders,
    };
  },

  async testTextProvider(_provider: TextProviderType = 'gemini', model?: string): Promise<ProviderTestResult> {
    return LocalGeminiService.testTextConnection(model);
  },

  async selectProviders(selection: {
    textProvider?: TextProviderType;
    voiceProvider?: VoiceProviderType;
    textModel?: string;
    backupModel?: string;
    backupEnabled?: boolean;
    voiceModel?: string;
    liveModel?: string;
    voiceId?: string;
  }): Promise<{ success: boolean; data: any }> {
    const saved = saveModelSelection({
      ...(selection.textModel !== undefined ? { primaryChatModel: selection.textModel } : {}),
      ...(selection.backupModel !== undefined ? { backupChatModel: selection.backupModel } : {}),
      ...(selection.backupEnabled !== undefined ? { backupEnabled: selection.backupEnabled } : {}),
      ...(selection.voiceModel !== undefined ? { voiceTtsModel: selection.voiceModel } : {}),
      ...(selection.liveModel !== undefined ? { liveVoiceModel: selection.liveModel } : {}),
      ...(selection.voiceId !== undefined ? { voicePersona: selection.voiceId as any } : {}),
    });
    return { success: true, data: saved };
  },

  async testVoiceProvider(_provider: VoiceProviderType = 'gemini', _text?: string, model?: string): Promise<ProviderTestResult> {
    return LocalGeminiService.testVoiceConnection(model);
  },

  // Usage Tracker & Client Tools (IndexedDB + Direct Client Providers)
  async getUsageSummary(): Promise<any> {
    return LocalGeminiService.getLocalUsageSummary();
  },

  async getToolsStatus() {
    return ClientToolsService.getToolsStatus();
  },

  async toggleTool(toolName: string, enabled?: boolean) {
    return ClientToolsService.toggleTool(toolName, enabled);
  },

  async testTool(toolName: string): Promise<ToolTestResult> {
    return ClientToolsService.testTool(toolName);
  },
};
