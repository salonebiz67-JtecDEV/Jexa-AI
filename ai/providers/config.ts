import {
  TextProviderType,
  VoiceProviderType,
  DEFAULT_BACKGROUND_MODEL,
  validateModelForRole,
} from '../../shared/types/provider';
import { resolveDirectGeminiModel } from './model-aliases';
import { LocalConfigManager } from '../../shared/config/local-config';

export function sanitizeTextModel(
  modelName: string | undefined,
  fallback: string,
  label: string,
  allowEmpty = true
): string {
  const trimmed = (modelName || '').trim();
  if (!trimmed) return allowEmpty ? '' : fallback;
  const role = label.toLowerCase().includes('backup') ? 'backup' : 'chat';
  const check = validateModelForRole(trimmed, role);
  if (!check.valid) {
    console.warn(`[AIConfig] Invalid ${role} model '${trimmed}' in ${label}: ${check.error}`);
    return allowEmpty ? '' : fallback;
  }
  return check.cleaned;
}

export function sanitizeVoiceModel(
  modelName: string | undefined,
  fallback: string,
  label: string,
  allowEmpty = true
): string {
  const trimmed = (modelName || '').trim();
  if (!trimmed) return allowEmpty ? '' : fallback;
  const check = validateModelForRole(trimmed, 'tts');
  if (!check.valid) {
    console.warn(`[AIConfig] Invalid voice model '${trimmed}' in ${label}: ${check.error}`);
    return allowEmpty ? '' : fallback;
  }
  return check.cleaned;
}

export function sanitizeLiveModel(
  modelName: string | undefined,
  fallback = '',
  label = 'LIVE_AI_MODEL',
  allowEmpty = true
): string {
  const trimmed = (modelName || '').trim();
  if (!trimmed) return allowEmpty ? '' : fallback;
  const check = validateModelForRole(trimmed, 'live');
  if (!check.valid) {
    console.warn(`[AIConfig] Invalid live model '${trimmed}' in ${label}: ${check.error}`);
    return allowEmpty ? '' : fallback;
  }
  return check.cleaned;
}

export function normalizeGatewayBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  // Support Render fromService hostport (e.g. "jexa-litellm-gateway:4000") by prepending http://
  const candidate =
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && /^[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(trimmed)
      ? `http://${trimmed}`
      : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return candidate;
    }
  } catch {
    // Invalid URL
  }
  return '';
}

export interface AIProvidersConfig {
  text: {
    provider: TextProviderType;
    apiKey?: string;
    model: string;
    backupModel: string;
    backupEnabled: boolean;
    backgroundModel: string;
    temperature: number;
    maxTokens: number;
    endpoint?: string;
  };
  gateway: {
    enabled: boolean;
    enforced: boolean;
    baseUrlConfigured: boolean;
    hasGatewayKey: boolean;
  };
  voice: {
    provider: VoiceProviderType;
    apiKey?: string;
    model: string;
    liveModel: string;
    voiceId: string;
    endpoint?: string;
  };
}

export function loadAIProvidersConfig(): AIProvidersConfig {
  const rawBaseUrl = (LocalConfigManager.get('LITELLM_BASE_URL') || '').trim();
  const litellmBaseUrl = normalizeGatewayBaseUrl(rawBaseUrl);
  const litellmKey = (
    LocalConfigManager.get('LITELLM_API_KEY') ||
    LocalConfigManager.get('LITELLM_MASTER_KEY') ||
    ''
  ).trim();
  const gatewayEnabled = Boolean(litellmBaseUrl && litellmKey);
  const requestedProvider = (LocalConfigManager.get('TEXT_AI_PROVIDER') || '').trim().toLowerCase();
  const gatewayEnforced = gatewayEnabled && LocalConfigManager.get('ENFORCE_LITELLM_GATEWAY') === 'true';

  const textProvider: TextProviderType =
    gatewayEnabled && (gatewayEnforced || requestedProvider === 'litellm') ? 'litellm' : 'gemini';

  const geminiLocal = LocalConfigManager.getGeminiConfig();

  const textApiKey =
    textProvider === 'litellm'
      ? litellmKey
      : LocalConfigManager.get('TEXT_AI_API_KEY') || geminiLocal.apiKey || '';

  const voiceApiKey =
    LocalConfigManager.get('VOICE_AI_API_KEY') || geminiLocal.voiceApiKey || '';

  const rawTextModel = sanitizeTextModel(
    LocalConfigManager.get('TEXT_AI_MODEL') || LocalConfigManager.get('GEMINI_MODEL') || geminiLocal.textModel || '',
    '',
    'TEXT_AI_MODEL',
    true
  );
  const rawBackupModel = sanitizeTextModel(
    LocalConfigManager.get('TEXT_AI_BACKUP_MODEL') || geminiLocal.backupModel || '',
    '',
    'TEXT_AI_BACKUP_MODEL',
    true
  );
  const rawBackgroundModel = sanitizeTextModel(
    LocalConfigManager.get('BACKGROUND_AI_MODEL') || '',
    DEFAULT_BACKGROUND_MODEL,
    'BACKGROUND_AI_MODEL',
    true
  );

  // Preserve empty selection when unset; map aliases only when a model is actually chosen
  const textModel =
    textProvider === 'litellm' ? rawTextModel : resolveDirectGeminiModel(rawTextModel, '');
  const textBackupModel =
    textProvider === 'litellm' ? rawBackupModel : resolveDirectGeminiModel(rawBackupModel, '');
  const backgroundModel =
    textProvider === 'litellm'
      ? rawBackgroundModel
      : resolveDirectGeminiModel(rawBackgroundModel, '');

  const voiceModel = sanitizeVoiceModel(
    LocalConfigManager.get('VOICE_AI_MODEL') || LocalConfigManager.get('GEMINI_VOICE_MODEL') || geminiLocal.voiceModel || '',
    '',
    'VOICE_AI_MODEL',
    true
  );
  const liveModel = sanitizeLiveModel(
    LocalConfigManager.get('LIVE_AI_MODEL') || geminiLocal.liveModel || '',
    '',
    'LIVE_AI_MODEL',
    true
  );

  return {
    text: {
      provider: textProvider,
      apiKey: textApiKey,
      model: textModel,
      backupModel: textBackupModel,
      backupEnabled: Boolean(geminiLocal.backupEnabled),
      backgroundModel,
      temperature: geminiLocal.temperature,
      maxTokens: geminiLocal.maxTokens,
      endpoint: undefined,
    },
    gateway: {
      enabled: gatewayEnabled,
      enforced: gatewayEnforced,
      baseUrlConfigured: Boolean(litellmBaseUrl),
      hasGatewayKey: Boolean(litellmKey),
    },
    voice: {
      provider: 'gemini',
      apiKey: voiceApiKey,
      model: voiceModel,
      liveModel,
      voiceId: geminiLocal.voiceName,
      endpoint: LocalConfigManager.get('VOICE_AI_ENDPOINT'),
    },
  };
}
