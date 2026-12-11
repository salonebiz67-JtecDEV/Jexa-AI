import { AIProviderRegistry } from '../../../ai/providers/registry';
import {
  VoiceSynthesisRequest,
  VoiceSynthesisResponse,
  VoiceProviderType,
  VoiceHealthResponse,
  ProviderError,
  validateModelForRole,
} from '../../../shared/types/provider';
import { UsageTracker } from './usage-tracker.service';

export class VoiceService {
  /**
   * Main entry point: converts text into speech using Gemini Neural TTS.
   */
  public static async speak(request: VoiceSynthesisRequest): Promise<VoiceSynthesisResponse> {
    return this.synthesizeSpeech(request);
  }

  public static async synthesizeSpeech(request: VoiceSynthesisRequest): Promise<VoiceSynthesisResponse> {
    const registry = AIProviderRegistry.getInstance();

    const candidateModel = (
      request.model !== undefined ? request.model : registry.getActiveVoiceModel() || ''
    ).trim();

    const check = validateModelForRole(candidateModel, 'tts');
    if (!check.valid) {
      throw new ProviderError(
        check.error || 'No Voice TTS model is selected. Open Settings to choose a TTS voice model.',
        'gemini',
        check.code || 'MODEL_NOT_SELECTED',
        400,
        candidateModel
      );
    }
    const targetModel = check.cleaned;

    const runWithTimeout = async <T>(promise: Promise<T>, timeoutMs = 20000): Promise<T> => {
      let timer: NodeJS.Timeout;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new ProviderError(
              'Voice synthesis timed out after 20 seconds.',
              'gemini',
              'VOICE_TIMEOUT',
              504,
              targetModel
            )
          );
        }, timeoutMs);
      });
      try {
        return await Promise.race([promise, timeoutPromise]);
      } finally {
        clearTimeout(timer!);
      }
    };

    const voiceStartTime = Date.now();
    try {
      const primaryProvider = registry.getVoiceProvider('gemini', targetModel);
      const res = await runWithTimeout(
        primaryProvider.synthesizeSpeech({ ...request, provider: 'gemini', model: targetModel }),
        20000
      );

      return res;
    } catch (primaryErr: any) {
      const is429 =
        primaryErr?.statusCode === 429 ||
        primaryErr?.code === 'QUOTA_EXHAUSTED' ||
        (primaryErr?.message || '').includes('429') ||
        (primaryErr?.message || '').includes('RESOURCE_EXHAUSTED') ||
        (primaryErr?.message || '').includes('quota');

      const isTimeout =
        primaryErr?.code === 'VOICE_TIMEOUT' ||
        (primaryErr?.message || '').includes('timed out') ||
        (primaryErr?.message || '').includes('timeout');

      if (!is429 && !isTimeout) {
        console.warn(`[VoiceService] Gemini voice synthesis failed (${targetModel}):`, primaryErr.message);
      } else {
        console.warn(`[VoiceService] Gemini voice synthesis ${isTimeout ? 'timed out' : 'quota exhausted'} (${targetModel}).`);
      }

      if (isTimeout) {
        UsageTracker.recordAICall({
          provider: 'gemini',
          model: targetModel,
          purpose: 'voice_tts',
          usageStatus: 'UNKNOWN',
          durationMs: Date.now() - voiceStartTime,
          status: 'error',
          errorStatusCode: 504,
          errorCode: 'VOICE_TIMEOUT',
          errorMessage: primaryErr?.message || 'Voice synthesis timed out after 20 seconds.',
        });
        throw new ProviderError(
          'Voice synthesis timed out after 20 seconds.',
          'gemini',
          'VOICE_TIMEOUT',
          504,
          targetModel
        );
      }

      if (is429) {
        if (primaryErr instanceof ProviderError) {
          throw primaryErr;
        }
        throw new ProviderError(
          `Gemini Voice (${targetModel}) quota exhausted. Try again shortly or pick another voice model in Settings.`,
          'gemini',
          'QUOTA_EXHAUSTED',
          429,
          targetModel
        );
      }

      if (primaryErr instanceof ProviderError) {
        throw primaryErr;
      }

      throw new ProviderError(
        primaryErr?.message || 'Gemini Voice is temporarily unavailable.',
        'gemini',
        'VOICE_SYNTHESIS_ERROR',
        500,
        targetModel
      );
    }
  }

  /**
   * Returns current configuration status for Gemini Voice
   */
  public static getHealth(): VoiceHealthResponse {
    const registry = AIProviderRegistry.getInstance();
    const gemini = registry.getVoiceProvider('gemini');

    return {
      gemini: {
        configured: Boolean(gemini?.isConfigured),
        provider: 'gemini',
        model: gemini?.modelName || '',
      },
    };
  }

  /**
   * Generates a real test audio clip using Gemini Voice and verifies end-to-end synthesis
   */
  public static async testProvider(
    _providerType: VoiceProviderType = 'gemini',
    customText?: string,
    customModel?: string
  ): Promise<{
    success: boolean;
    provider: VoiceProviderType;
    model: string;
    audioUrl?: string;
    format?: string;
    durationSeconds?: number;
    latencyMs: number;
    message: string;
  }> {
    const registry = AIProviderRegistry.getInstance();
    const candidateModel = (customModel !== undefined ? customModel : registry.getActiveVoiceModel() || '').trim();
    const check = validateModelForRole(candidateModel, 'tts');
    if (!check.valid) {
      throw new ProviderError(
        check.error || 'No Voice TTS model is selected. Open Settings to choose a TTS voice model.',
        'gemini',
        check.code || 'MODEL_NOT_SELECTED',
        400,
        candidateModel
      );
    }
    const targetModel = check.cleaned;
    const provider = registry.getVoiceProvider('gemini', targetModel);

    if (!provider || !provider.isConfigured) {
      throw new ProviderError(
        'Gemini voice is not configured. Check GEMINI_API_KEY on the server.',
        'gemini',
        'MISSING_CREDENTIALS',
        400,
        targetModel
      );
    }

    const startTime = Date.now();
    const testText =
      customText || 'JEXA voice system online. Gemini neural speech generation test successful.';

    const res = await provider.synthesizeSpeech({
      text: testText,
      voiceId: 'aura',
      provider: 'gemini',
      model: targetModel,
    });

    const latencyMs = Date.now() - startTime;

    return {
      success: true,
      provider: 'gemini',
      model: res.model || targetModel,
      audioUrl: res.audioUrl,
      format: res.format,
      durationSeconds: res.durationSeconds,
      latencyMs,
      message: 'Voice generated successfully',
    };
  }
}
