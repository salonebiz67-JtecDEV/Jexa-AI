import { ITextAIProvider } from './text-provider.interface';
import { IVoiceAIProvider } from './voice-provider.interface';
import { GeminiTextAIProvider } from './gemini.provider';
import { GeminiVoiceAIProvider } from './gemini-voice.provider';
import { LiteLLMTextAIProvider } from './litellm.provider';
import { resolveDirectGeminiModel, resolveLiteLLMModelAlias } from './model-aliases';
import {
  ProviderStatus,
  TextProviderType,
  VoiceProviderType,
  ProviderDetail,
  ProviderHealthStatus,
  ProviderError,
  validateModelForRole,
} from '../../shared/types/provider';
import {
  AIProvidersConfig,
  loadAIProvidersConfig,
  sanitizeTextModel,
  sanitizeVoiceModel,
  sanitizeLiveModel,
} from './config';

export class AIProviderRegistry {
  private static instance: AIProviderRegistry;
  private textProviders: Map<TextProviderType, ITextAIProvider> = new Map();
  private voiceProviders: Map<VoiceProviderType, IVoiceAIProvider> = new Map();
  private defaultTextType: TextProviderType = 'gemini';
  private defaultVoiceType: VoiceProviderType = 'gemini';
  private config: AIProvidersConfig;

  private activeTextModel: string;
  private activeBackupModel: string;
  private backupEnabled: boolean;
  private activeVoiceModel: string;
  private activeLiveModel: string;

  private backupTextProvider: ITextAIProvider | null;
  private backgroundTextProvider: ITextAIProvider;

  private constructor() {
    this.config = loadAIProvidersConfig();
    this.defaultTextType = this.config.text.provider;
    this.activeTextModel = this.config.text.model;
    this.activeBackupModel = this.config.text.backupModel;
    this.backupEnabled = Boolean(this.config.text.backupEnabled);
    this.activeVoiceModel = this.config.voice.model;
    this.activeLiveModel = this.config.voice.liveModel;

    const geminiText = new GeminiTextAIProvider(resolveDirectGeminiModel(this.activeTextModel, ''));
    const geminiBackup = this.activeBackupModel
      ? new GeminiTextAIProvider(resolveDirectGeminiModel(this.activeBackupModel, ''))
      : null;
    const geminiBackground = new GeminiTextAIProvider(resolveDirectGeminiModel(this.config.text.backgroundModel, ''));

    const litellmText = new LiteLLMTextAIProvider(this.activeTextModel);
    const litellmBackup = this.activeBackupModel ? new LiteLLMTextAIProvider(this.activeBackupModel) : null;
    const litellmBackground = new LiteLLMTextAIProvider(this.config.text.backgroundModel);

    const geminiVoice = new GeminiVoiceAIProvider(this.activeVoiceModel);

    this.textProviders.set('gemini', geminiText);
    this.textProviders.set('litellm', litellmText);
    this.voiceProviders.set('gemini', geminiVoice);

    if (this.defaultTextType === 'litellm' && (litellmText.isConfigured || this.config.gateway.enforced)) {
      this.defaultTextType = 'litellm';
      this.backupTextProvider = litellmBackup && (litellmBackup.isConfigured || this.config.gateway.enforced)
        ? litellmBackup
        : null;
      this.backgroundTextProvider =
        litellmBackground.isConfigured || this.config.gateway.enforced ? litellmBackground : litellmText;
      if (!litellmText.isConfigured) {
        console.error(
          '[AIProviderRegistry] CRITICAL: ENFORCE_LITELLM_GATEWAY=true but LiteLLM is not configured. Chat will fail closed until LITELLM_BASE_URL and LITELLM_API_KEY are set.'
        );
      }
    } else {
      this.defaultTextType = 'gemini';
      this.backupTextProvider = geminiBackup && geminiBackup.isConfigured ? geminiBackup : null;
      this.backgroundTextProvider = geminiBackground.isConfigured ? geminiBackground : geminiText;
    }

    const activePrimary = this.textProviders.get(this.defaultTextType) || geminiText;
    console.log(
      `[AIProviderRegistry] Active text route: ${this.defaultTextType} (${activePrimary.modelName || 'not selected'}, configured=${activePrimary.isConfigured}, enforced=${this.config.gateway.enforced}) | Backup: ${this.backupTextProvider?.modelName || 'not selected'} (enabled=${this.backupEnabled}) | Voice: gemini (${geminiVoice.modelName || 'not selected'}, configured=${geminiVoice.isConfigured}) | Live: ${this.activeLiveModel || 'not selected'}`
    );
  }

  public static getInstance(): AIProviderRegistry {
    if (!AIProviderRegistry.instance) {
      AIProviderRegistry.instance = new AIProviderRegistry();
    }
    return AIProviderRegistry.instance;
  }

  public static reload(): AIProviderRegistry {
    AIProviderRegistry.instance = new AIProviderRegistry();
    return AIProviderRegistry.instance;
  }

  public getConfig(): AIProvidersConfig {
    return this.config;
  }

  public isGatewayActive(): boolean {
    const litellm = this.textProviders.get('litellm');
    return this.defaultTextType === 'litellm' && Boolean(litellm?.isConfigured);
  }

  public isGatewayEnforced(): boolean {
    return Boolean(this.config.gateway.enforced);
  }

  public async checkGatewayHealth(): Promise<{
    configured: boolean;
    active: boolean;
    enforced: boolean;
    reachable: boolean;
    latencyMs: number;
    error?: string;
  }> {
    const litellm = this.textProviders.get('litellm') as LiteLLMTextAIProvider | undefined;
    const active = this.isGatewayActive();
    const enforced = this.isGatewayEnforced();

    if (!litellm || !litellm.isConfigured) {
      return {
        configured: false,
        active,
        enforced,
        reachable: false,
        latencyMs: 0,
        error: litellm?.lastError || 'LiteLLM gateway is not configured.',
      };
    }

    const health = await litellm.checkGatewayHealth();
    return {
      configured: true,
      active,
      enforced,
      reachable: health.reachable,
      latencyMs: health.latencyMs,
      error: health.error,
    };
  }

  public getActiveTextModel(): string {
    return this.activeTextModel;
  }

  public getActiveBackupModel(): string {
    return this.activeBackupModel;
  }

  public getBackupEnabled(): boolean {
    return this.backupEnabled;
  }

  public getActiveVoiceModel(): string {
    return this.activeVoiceModel;
  }

  public getActiveLiveModel(): string {
    return this.activeLiveModel;
  }

  public setSelectedModels(models: {
    textModel?: string;
    backupModel?: string;
    backupEnabled?: boolean;
    voiceModel?: string;
    liveModel?: string;
  }): void {
    const useGateway = this.isGatewayActive() || this.isGatewayEnforced();

    if (models.textModel !== undefined) {
      const clean = sanitizeTextModel(models.textModel, '', 'selectedTextModel', true);
      this.activeTextModel = clean;
      this.textProviders.set('gemini', new GeminiTextAIProvider(resolveDirectGeminiModel(clean, '')));
      if (useGateway || this.textProviders.get('litellm')?.isConfigured) {
        this.textProviders.set('litellm', new LiteLLMTextAIProvider(clean));
      }
    }
    if (models.backupModel !== undefined) {
      const cleanBackup = sanitizeTextModel(models.backupModel, '', 'selectedBackupModel', true);
      this.activeBackupModel = cleanBackup;
      this.backupTextProvider = cleanBackup
        ? useGateway
          ? new LiteLLMTextAIProvider(cleanBackup)
          : new GeminiTextAIProvider(resolveDirectGeminiModel(cleanBackup, ''))
        : null;
    }
    if (models.backupEnabled !== undefined) {
      this.backupEnabled = Boolean(models.backupEnabled);
    }
    if (models.voiceModel !== undefined) {
      const cleanVoice = sanitizeVoiceModel(models.voiceModel, '', 'selectedVoiceModel', true);
      this.activeVoiceModel = cleanVoice;
      this.voiceProviders.set('gemini', new GeminiVoiceAIProvider(cleanVoice));
    }
    if (models.liveModel !== undefined) {
      this.activeLiveModel = sanitizeLiveModel(models.liveModel, '', 'selectedLiveModel', true);
    }
  }

  public getTextProvider(type?: TextProviderType, customModel?: string): ITextAIProvider {
    const useGateway = this.isGatewayActive() || this.isGatewayEnforced();
    const effectiveType: TextProviderType =
      useGateway && (!type || type === 'gemini' || type === 'litellm' || type === 'groq')
        ? 'litellm'
        : type === 'litellm' && (this.textProviders.get('litellm')?.isConfigured || this.isGatewayEnforced())
        ? 'litellm'
        : 'gemini';

    if (customModel !== undefined) {
      const check = validateModelForRole(customModel, 'chat');
      if (!check.valid) {
        throw new ProviderError(
          check.error || 'Invalid chat model.',
          effectiveType,
          check.code || 'INVALID_MODEL_TYPE',
          400,
          customModel
        );
      }

      const existing = this.textProviders.get(effectiveType);
      if (effectiveType === 'litellm') {
        const alias = resolveLiteLLMModelAlias(check.cleaned, check.cleaned);
        if (existing && existing.modelName === alias) {
          return existing;
        }
        return new LiteLLMTextAIProvider(alias);
      }

      const directModel = resolveDirectGeminiModel(check.cleaned, check.cleaned);
      if (existing && existing.modelName === directModel) {
        return existing;
      }
      return new GeminiTextAIProvider(directModel);
    }

    const provider = this.textProviders.get(effectiveType) || this.textProviders.get('gemini');
    if (provider) return provider;
    throw new Error('[AIProviderRegistry] Text provider unavailable.');
  }

  public getBackupTextProvider(customBackupModel?: string): ITextAIProvider | null {
    const useGateway = this.isGatewayActive() || this.isGatewayEnforced();
    if (customBackupModel !== undefined) {
      const trimmed = customBackupModel.trim();
      if (!trimmed) return null;
      const check = validateModelForRole(trimmed, 'backup');
      if (!check.valid) {
        return null;
      }
      if (useGateway) {
        const alias = resolveLiteLLMModelAlias(check.cleaned, check.cleaned);
        if (this.backupTextProvider && this.backupTextProvider.modelName === alias) {
          return this.backupTextProvider;
        }
        return new LiteLLMTextAIProvider(alias);
      }
      const directModel = resolveDirectGeminiModel(check.cleaned, check.cleaned);
      if (this.backupTextProvider && this.backupTextProvider.modelName === directModel) {
        return this.backupTextProvider;
      }
      return new GeminiTextAIProvider(directModel);
    }
    return this.backupTextProvider;
  }

  public getBackgroundTextProvider(): ITextAIProvider {
    return this.backgroundTextProvider || this.getTextProvider(this.defaultTextType);
  }

  public clearTextProviderError(type?: TextProviderType): void {
    const target = type ? this.textProviders.get(type) : this.textProviders.get(this.defaultTextType);
    if (target && 'lastError' in target) {
      (target as any).lastError = undefined;
    }
    if (!type || type === 'gemini') {
      const gemini = this.textProviders.get('gemini');
      if (gemini && 'lastError' in gemini) {
        (gemini as any).lastError = undefined;
      }
    }
  }

  public getFallbackCandidateProviders(
    _excludeModels: Set<string>,
    _preferredType?: TextProviderType,
    backupEnabledOverride?: boolean
  ): ITextAIProvider[] {
    const isEnabled = backupEnabledOverride !== undefined ? backupEnabledOverride : this.backupEnabled;
    if (!isEnabled) {
      return [];
    }
    // Strictly respect only the owner's selected backup model — never cascade into unchosen models
    return [];
  }

  public getVoiceProvider(_type?: VoiceProviderType, customModel?: string): IVoiceAIProvider {
    if (customModel !== undefined) {
      const check = validateModelForRole(customModel, 'tts');
      if (!check.valid) {
        throw new ProviderError(
          check.error || 'Invalid Voice TTS model.',
          'gemini',
          check.code || 'INVALID_MODEL_TYPE',
          400,
          customModel
        );
      }
      const existing = this.voiceProviders.get('gemini');
      if (existing && existing.modelName === check.cleaned) {
        return existing;
      }
      return new GeminiVoiceAIProvider(check.cleaned);
    }
    const provider = this.voiceProviders.get('gemini');
    if (provider) return provider;
    throw new Error('[AIProviderRegistry] Gemini voice provider unavailable.');
  }

  public registerTextProvider(provider: ITextAIProvider): void {
    this.textProviders.set(provider.providerType, provider);
  }

  public registerVoiceProvider(provider: IVoiceAIProvider): void {
    this.voiceProviders.set(provider.providerType, provider);
  }

  public setDefaultTextType(type: TextProviderType): void {
    if (type === 'litellm' && !this.textProviders.get('litellm')?.isConfigured) {
      return;
    }
    this.defaultTextType = type;
  }

  public setDefaultVoiceType(type: VoiceProviderType): void {
    this.defaultVoiceType = type;
  }

  public getDefaultTextType(): TextProviderType {
    return this.defaultTextType;
  }

  public getDefaultVoiceType(): VoiceProviderType {
    return this.defaultVoiceType;
  }

  public async testTextProvider(type?: TextProviderType, customModel?: string): Promise<{
    success: boolean;
    latencyMs: number;
    model: string;
    code?: string;
    status?: ProviderHealthStatus;
    error?: string;
  }> {
    const check = validateModelForRole(customModel ?? this.activeTextModel, 'chat');
    if (!check.valid) {
      return {
        success: false,
        latencyMs: 0,
        model: customModel || this.activeTextModel || '',
        code: check.code || 'INVALID_MODEL_TYPE',
        status: 'ERROR',
        error: check.error,
      };
    }

    const provider = this.getTextProvider(type || this.defaultTextType, check.cleaned);
    if ('testConnection' in provider && typeof (provider as any).testConnection === 'function') {
      const res = await (provider as any).testConnection(check.cleaned);
      const status: ProviderHealthStatus = res.success
        ? 'CONNECTED'
        : !provider.isConfigured
        ? 'NOT_CONFIGURED'
        : res.error?.includes('404') || res.error?.includes('not found')
        ? 'MODEL_NOT_FOUND'
        : res.error?.includes('401') || res.error?.includes('API_KEY')
        ? 'AUTHENTICATION_ERROR'
        : res.error?.includes('429') || res.error?.includes('quota')
        ? 'QUOTA_EXHAUSTED'
        : 'UNAVAILABLE';
      return { ...res, status };
    }

    const startTime = Date.now();
    try {
      const res = await provider.generateResponse({
        model: check.cleaned,
        systemPrompt: 'Respond with exactly: ping',
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 16,
        temperature: 0.1,
      });
      return { success: true, latencyMs: Date.now() - startTime, model: res.model, status: 'CONNECTED' };
    } catch (err: any) {
      return {
        success: false,
        latencyMs: Date.now() - startTime,
        model: check.cleaned || provider.modelName,
        code: err.code || 'UNAVAILABLE',
        status: !provider.isConfigured ? 'NOT_CONFIGURED' : 'UNAVAILABLE',
        error: err.message,
      };
    }
  }

  public async testVoiceProvider(_type?: VoiceProviderType, customModel?: string): Promise<{
    success: boolean;
    latencyMs: number;
    model: string;
    voiceId?: string;
    audioUrl?: string;
    code?: string;
    status?: ProviderHealthStatus;
    error?: string;
    message?: string;
  }> {
    const check = validateModelForRole(customModel ?? this.activeVoiceModel, 'tts');
    if (!check.valid) {
      return {
        success: false,
        latencyMs: 0,
        model: customModel || this.activeVoiceModel || '',
        code: check.code || 'INVALID_MODEL_TYPE',
        status: 'ERROR',
        error: check.error,
      };
    }

    const provider = this.getVoiceProvider('gemini', check.cleaned);
    if ('testConnection' in provider && typeof (provider as any).testConnection === 'function') {
      return await (provider as any).testConnection(check.cleaned);
    }

    const startTime = Date.now();
    try {
      const res = await provider.synthesizeSpeech({ text: 'Hello', voiceId: 'aura', model: check.cleaned });
      return {
        success: Boolean(res.audioUrl),
        latencyMs: Date.now() - startTime,
        model: res.model || provider.modelName,
        audioUrl: res.audioUrl,
        code: 'CONNECTED',
        status: 'CONNECTED',
        message: 'Voice generated successfully',
      };
    } catch (err: any) {
      return {
        success: false,
        latencyMs: Date.now() - startTime,
        model: check.cleaned || provider.modelName,
        code: (err as any).code || 'UNAVAILABLE',
        status: !provider.isConfigured ? 'NOT_CONFIGURED' : 'UNAVAILABLE',
        error: err.message,
      };
    }
  }

  public getStatus(
    hasSupabase: boolean,
    _activeTextType?: TextProviderType,
    _activeVoiceType?: VoiceProviderType,
    selectedTextModel?: string,
    selectedBackupModel?: string,
    selectedVoiceModel?: string,
    backupEnabledOverride?: boolean,
    selectedLiveModel?: string
  ): ProviderStatus {
    const litellmText = this.textProviders.get('litellm');
    const geminiText = this.textProviders.get('gemini');
    const geminiVoice = this.voiceProviders.get('gemini') as any;

    const gatewayActive = this.isGatewayActive();
    const routeViaGateway = gatewayActive || this.isGatewayEnforced();
    const activeTextProvider = routeViaGateway ? litellmText : geminiText;

    const currentTextModel =
      selectedTextModel !== undefined
        ? sanitizeTextModel(selectedTextModel, '', 'statusTextModel', true)
        : this.activeTextModel;
    const currentBackupModel =
      selectedBackupModel !== undefined
        ? sanitizeTextModel(selectedBackupModel, '', 'statusBackupModel', true)
        : this.activeBackupModel;
    const currentVoiceModel =
      selectedVoiceModel !== undefined
        ? sanitizeVoiceModel(selectedVoiceModel, '', 'statusVoiceModel', true)
        : this.activeVoiceModel;
    const currentLiveModel =
      selectedLiveModel !== undefined
        ? sanitizeLiveModel(selectedLiveModel, '', 'statusLiveModel', true)
        : this.activeLiveModel;
    const currentBackupEnabled =
      backupEnabledOverride !== undefined ? Boolean(backupEnabledOverride) : this.backupEnabled;

    const textStatus: ProviderHealthStatus =
      !activeTextProvider?.isConfigured || !currentTextModel
        ? 'NOT_CONFIGURED'
        : (activeTextProvider as any)?.lastError
        ? 'UNAVAILABLE'
        : 'CONNECTED';

    const geminiTextStatus: ProviderHealthStatus =
      !geminiText?.isConfigured || !currentTextModel
        ? 'NOT_CONFIGURED'
        : (geminiText as any)?.lastError
        ? 'UNAVAILABLE'
        : 'CONNECTED';

    const geminiVoiceStatus: ProviderHealthStatus = !currentVoiceModel
      ? 'NOT_CONFIGURED'
      : geminiVoice?.getStatus
      ? geminiVoice.getStatus()
      : !geminiVoice?.isConfigured
      ? 'NOT_CONFIGURED'
      : 'UNAVAILABLE';

    const availableTextProviders: ProviderDetail[] = [
      ...(litellmText?.isConfigured || routeViaGateway
        ? [
            {
              type: 'litellm',
              name: 'LiteLLM AI Gateway',
              isConfigured: Boolean(litellmText?.isConfigured),
              model: currentTextModel ? resolveLiteLLMModelAlias(currentTextModel, currentTextModel) : '',
              description:
                routeViaGateway && !gatewayActive
                  ? 'LiteLLM gateway enforced (missing LITELLM_BASE_URL or LITELLM_API_KEY)'
                  : 'Private LiteLLM gateway routing Gemini & Groq',
              status: textStatus,
              error: (litellmText as any)?.lastError,
            },
          ]
        : []),
      {
        type: 'gemini',
        name: 'Google Gemini',
        isConfigured: Boolean(geminiText?.isConfigured),
        model: currentTextModel,
        description: routeViaGateway
          ? 'Google Gemini (routed via LiteLLM Gateway)'
          : 'Google Gemini chat, reasoning & native tool execution',
        status: routeViaGateway ? textStatus : geminiTextStatus,
        error: routeViaGateway ? (litellmText as any)?.lastError : (geminiText as any)?.lastError,
      },
    ];

    const availableVoiceProviders: ProviderDetail[] = [
      {
        type: 'gemini',
        name: 'Gemini Voice TTS',
        isConfigured: Boolean(geminiVoice?.isConfigured),
        model: currentVoiceModel,
        voiceId: 'Aoede (Aura) / Fenrir (Atlas) / Kore (Lyra)',
        description: 'Expressive neural speech synthesis powered by Google Gemini',
        status: geminiVoiceStatus,
        error: geminiVoice?.lastError,
        lastSuccessfulTest: geminiVoice?.lastSuccessfulTest,
      },
    ];

    return {
      textProvider: {
        type: routeViaGateway ? 'litellm' : 'gemini',
        isConfigured: Boolean(activeTextProvider?.isConfigured),
        hasApiKey: Boolean(activeTextProvider?.isConfigured),
        model: currentTextModel,
        backupModel: currentBackupModel,
        backupEnabled: currentBackupEnabled,
        status: textStatus,
        description: !currentTextModel
          ? 'Choose a primary Gemini chat model in Settings'
          : gatewayActive
          ? 'Private LiteLLM AI Gateway active'
          : routeViaGateway
          ? 'LiteLLM AI Gateway enforced (unconfigured)'
          : 'Google Gemini active',
        lastError: (activeTextProvider as any)?.lastError,
      },
      voiceProvider: {
        type: 'gemini',
        isConfigured: Boolean(geminiVoice?.isConfigured),
        hasApiKey: Boolean(geminiVoice?.isConfigured),
        model: currentVoiceModel,
        liveModel: currentLiveModel,
        voiceId: 'Aoede / Fenrir / Kore',
        status: geminiVoiceStatus,
        description: !currentVoiceModel
          ? 'Choose a Gemini TTS voice model in Settings'
          : 'Gemini Neural Voice active',
        lastError: geminiVoice?.lastError,
        lastSuccessfulTest: geminiVoice?.lastSuccessfulTest,
      },
      availableTextProviders,
      availableVoiceProviders,
      database: {
        type: hasSupabase ? 'supabase' : 'in_memory_fallback',
        isConfigured: hasSupabase,
        status: hasSupabase ? 'connected' : 'unconfigured_fallback',
      },
      isProductionReady:
        Boolean(activeTextProvider?.isConfigured) &&
        Boolean(geminiVoice?.isConfigured) &&
        Boolean(currentTextModel),
    };
  }
}
