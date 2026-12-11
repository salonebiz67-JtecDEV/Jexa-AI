import { BrainProfile } from '../types/brain';
import {
  ModelRole,
  validateModelForRole,
  FREE_GEMINI_CHAT_MODELS,
  FREE_GEMINI_VOICE_MODELS,
  FREE_GEMINI_LIVE_MODELS,
  GeminiModelOption,
} from '../types/provider';

export { FREE_GEMINI_CHAT_MODELS, FREE_GEMINI_VOICE_MODELS, FREE_GEMINI_LIVE_MODELS };
export type { GeminiModelOption };

export const MODEL_SELECTION_STORAGE_KEY = 'jexa_model_selection_v1';
export const LEGACY_MODEL_KEYS = {
  primaryChatModel: 'jexa_text_model',
  backupChatModel: 'jexa_backup_model',
  backupEnabled: 'jexa_backup_enabled',
  voiceTtsModel: 'jexa_voice_model',
  liveVoiceModel: 'jexa_live_model',
  voicePersona: 'jexa_voice_name',
} as const;

export const ALLOWED_VOICE_PERSONAS = ['aura', 'atlas', 'lyra'] as const;
export type VoicePersonaId = (typeof ALLOWED_VOICE_PERSONAS)[number];

export interface AuthoritativeModelSelection {
  primaryChatModel: string;
  backupChatModel: string;
  backupEnabled: boolean;
  voiceTtsModel: string;
  liveVoiceModel: string;
  voicePersona: VoicePersonaId;
  updatedAt: string | null;
}

const memoryStore = new Map<string, string>();
const listeners = new Set<(state: AuthoritativeModelSelection) => void>();

function readRawKey(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // Restricted storage (private browsing / webview)
  }
  return memoryStore.get(key) ?? null;
}

function writeRawKey(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota/security errors
  }
  memoryStore.set(key, value);
}

function removeRawKey(key: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
  memoryStore.delete(key);
}

function sanitizeStoredModel(value: unknown, role: ModelRole): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const check = validateModelForRole(trimmed, role);
  return check.valid ? check.cleaned : '';
}

function normalizePersona(value: unknown): VoicePersonaId {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (clean === 'atlas' || clean === 'lyra' || clean === 'aura') {
    return clean;
  }
  return 'aura';
}

function parseBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function createEmptySelection(): AuthoritativeModelSelection {
  return {
    primaryChatModel: '',
    backupChatModel: '',
    backupEnabled: false,
    voiceTtsModel: '',
    liveVoiceModel: '',
    voicePersona: 'aura',
    updatedAt: null,
  };
}

function persistSelectionState(state: AuthoritativeModelSelection): void {
  writeRawKey(MODEL_SELECTION_STORAGE_KEY, JSON.stringify(state));

  if (state.primaryChatModel) {
    writeRawKey(LEGACY_MODEL_KEYS.primaryChatModel, state.primaryChatModel);
  } else {
    removeRawKey(LEGACY_MODEL_KEYS.primaryChatModel);
  }

  if (state.backupChatModel) {
    writeRawKey(LEGACY_MODEL_KEYS.backupChatModel, state.backupChatModel);
  } else {
    removeRawKey(LEGACY_MODEL_KEYS.backupChatModel);
  }

  writeRawKey(LEGACY_MODEL_KEYS.backupEnabled, String(state.backupEnabled));

  if (state.voiceTtsModel) {
    writeRawKey(LEGACY_MODEL_KEYS.voiceTtsModel, state.voiceTtsModel);
  } else {
    removeRawKey(LEGACY_MODEL_KEYS.voiceTtsModel);
  }

  if (state.liveVoiceModel) {
    writeRawKey(LEGACY_MODEL_KEYS.liveVoiceModel, state.liveVoiceModel);
  } else {
    removeRawKey(LEGACY_MODEL_KEYS.liveVoiceModel);
  }

  writeRawKey(LEGACY_MODEL_KEYS.voicePersona, state.voicePersona);
}

function notifySubscribers(state: AuthoritativeModelSelection): void {
  for (const listener of listeners) {
    try {
      listener(state);
    } catch {
      // Ignore subscriber error
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('jexa:model-selection-updated', { detail: state }));
    } catch {
      // Ignore dispatch error
    }
  }
}

/**
 * Authoritative reader for device-persisted AI model selections.
 * NEVER invents or saves any default model on fresh install or refresh.
 */
export function getModelSelection(): AuthoritativeModelSelection {
  const rawEnvelope = readRawKey(MODEL_SELECTION_STORAGE_KEY);
  const legacyText = readRawKey(LEGACY_MODEL_KEYS.primaryChatModel);
  const legacyBackup = readRawKey(LEGACY_MODEL_KEYS.backupChatModel);
  const legacyBackupEnabled = readRawKey(LEGACY_MODEL_KEYS.backupEnabled);
  const legacyVoice = readRawKey(LEGACY_MODEL_KEYS.voiceTtsModel);
  const legacyLive = readRawKey(LEGACY_MODEL_KEYS.liveVoiceModel);
  const legacyPersona = readRawKey(LEGACY_MODEL_KEYS.voicePersona);

  let parsed: Partial<AuthoritativeModelSelection> | null = null;
  if (rawEnvelope) {
    try {
      parsed = JSON.parse(rawEnvelope);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object') {
    return {
      primaryChatModel: sanitizeStoredModel(parsed.primaryChatModel ?? legacyText ?? '', 'chat'),
      backupChatModel: sanitizeStoredModel(parsed.backupChatModel ?? legacyBackup ?? '', 'backup'),
      backupEnabled:
        parsed.backupEnabled !== undefined
          ? parseBool(parsed.backupEnabled, false)
          : parseBool(legacyBackupEnabled, false),
      voiceTtsModel: sanitizeStoredModel(parsed.voiceTtsModel ?? legacyVoice ?? '', 'tts'),
      liveVoiceModel: sanitizeStoredModel(parsed.liveVoiceModel ?? legacyLive ?? '', 'live'),
      voicePersona: normalizePersona(parsed.voicePersona ?? legacyPersona ?? 'aura'),
      updatedAt: typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim() ? parsed.updatedAt : null,
    };
  }

  // Upgrade path: migrate any previously saved legacy device keys without introducing defaults
  const hasAnyLegacy = Boolean(
    legacyText || legacyBackup || legacyBackupEnabled !== null || legacyVoice || legacyLive || legacyPersona
  );
  if (!hasAnyLegacy) {
    return createEmptySelection();
  }

  return {
    primaryChatModel: sanitizeStoredModel(legacyText, 'chat'),
    backupChatModel: sanitizeStoredModel(legacyBackup, 'backup'),
    backupEnabled: parseBool(legacyBackupEnabled, false),
    voiceTtsModel: sanitizeStoredModel(legacyVoice, 'tts'),
    liveVoiceModel: sanitizeStoredModel(legacyLive, 'live'),
    voicePersona: normalizePersona(legacyPersona),
    updatedAt:
      legacyText || legacyBackup || legacyVoice || legacyLive ? new Date().toISOString() : null,
  };
}

export function hasExplicitModelSelection(): boolean {
  const sel = getModelSelection();
  return Boolean(
    sel.updatedAt ||
      sel.primaryChatModel ||
      sel.backupChatModel ||
      sel.voiceTtsModel ||
      sel.liveVoiceModel
  );
}

/**
 * Persists owner model selections authoritatively on device storage.
 * Validates compatibility for non-empty model IDs so invalid models are rejected rather than silently swapped.
 */
export function saveModelSelection(
  updates: Partial<Omit<AuthoritativeModelSelection, 'updatedAt'>>
): AuthoritativeModelSelection {
  const current = getModelSelection();
  const next: AuthoritativeModelSelection = {
    ...current,
    updatedAt: new Date().toISOString(),
  };

  if (updates.primaryChatModel !== undefined) {
    const clean = (updates.primaryChatModel || '').trim();
    if (clean === '') {
      next.primaryChatModel = '';
    } else {
      const check = validateModelForRole(clean, 'chat');
      if (!check.valid) throw new Error(check.error || 'Invalid primary chat model.');
      next.primaryChatModel = check.cleaned;
    }
  }

  if (updates.backupChatModel !== undefined) {
    const clean = (updates.backupChatModel || '').trim();
    if (clean === '') {
      next.backupChatModel = '';
    } else {
      const check = validateModelForRole(clean, 'backup');
      if (!check.valid) throw new Error(check.error || 'Invalid backup chat model.');
      next.backupChatModel = check.cleaned;
    }
  }

  if (updates.backupEnabled !== undefined) {
    next.backupEnabled = Boolean(updates.backupEnabled);
  }

  if (updates.voiceTtsModel !== undefined) {
    const clean = (updates.voiceTtsModel || '').trim();
    if (clean === '') {
      next.voiceTtsModel = '';
    } else {
      const check = validateModelForRole(clean, 'tts');
      if (!check.valid) throw new Error(check.error || 'Invalid Voice TTS model.');
      next.voiceTtsModel = check.cleaned;
    }
  }

  if (updates.liveVoiceModel !== undefined) {
    const clean = (updates.liveVoiceModel || '').trim();
    if (clean === '') {
      next.liveVoiceModel = '';
    } else {
      const check = validateModelForRole(clean, 'live');
      if (!check.valid) throw new Error(check.error || 'Invalid Live Voice model.');
      next.liveVoiceModel = check.cleaned;
    }
  }

  if (updates.voicePersona !== undefined) {
    next.voicePersona = normalizePersona(updates.voicePersona);
  }

  persistSelectionState(next);
  notifySubscribers(next);
  return next;
}

/**
 * Clears all saved model selections back to empty ("Choose a model") and disables backup.
 */
export function resetModelSelection(): AuthoritativeModelSelection {
  removeRawKey(MODEL_SELECTION_STORAGE_KEY);
  for (const key of Object.values(LEGACY_MODEL_KEYS)) {
    removeRawKey(key);
  }
  const empty = createEmptySelection();
  notifySubscribers(empty);
  return empty;
}

/**
 * Safely reconciles server profile responses with local device authority.
 * Rule:
 *  - Server sync MUST NEVER overwrite an existing or newer local selection.
 *  - If server carries an older timestamp (or no timestamp / unconfigured defaults), local wins unconditionally.
 */
export function mergeServerBrainProfileSafely(
  serverProfile?: Partial<BrainProfile> | null,
  localState: AuthoritativeModelSelection = getModelSelection()
): AuthoritativeModelSelection {
  if (!serverProfile) return localState;

  const localTs = localState.updatedAt ? Date.parse(localState.updatedAt) : NaN;
  const serverTs = serverProfile.modelSelectionUpdatedAt
    ? Date.parse(serverProfile.modelSelectionUpdatedAt)
    : NaN;

  // Never let server without a valid explicit selection timestamp touch local choices
  if (!Number.isFinite(serverTs)) {
    return localState;
  }

  // Never let an older or equal server profile overwrite a newer or already-saved local choice
  if (Number.isFinite(localTs) && localTs >= serverTs) {
    return localState;
  }

  // Only populate individual fields that are genuinely unset locally when server has a newer explicit timestamp
  const merged: AuthoritativeModelSelection = { ...localState };
  let changed = false;

  if (!merged.primaryChatModel && serverProfile.selectedTextModel) {
    const c = sanitizeStoredModel(serverProfile.selectedTextModel, 'chat');
    if (c) {
      merged.primaryChatModel = c;
      changed = true;
    }
  }
  if (!merged.backupChatModel && serverProfile.selectedBackupModel) {
    const c = sanitizeStoredModel(serverProfile.selectedBackupModel, 'backup');
    if (c) {
      merged.backupChatModel = c;
      changed = true;
    }
  }
  if (localState.updatedAt === null && typeof serverProfile.backupEnabled === 'boolean') {
    merged.backupEnabled = serverProfile.backupEnabled;
    changed = true;
  }
  if (!merged.voiceTtsModel && serverProfile.selectedVoiceModel) {
    const c = sanitizeStoredModel(serverProfile.selectedVoiceModel, 'tts');
    if (c) {
      merged.voiceTtsModel = c;
      changed = true;
    }
  }
  if (!merged.liveVoiceModel && serverProfile.selectedLiveModel) {
    const c = sanitizeStoredModel(serverProfile.selectedLiveModel, 'live');
    if (c) {
      merged.liveVoiceModel = c;
      changed = true;
    }
  }

  if (changed) {
    merged.updatedAt = serverProfile.modelSelectionUpdatedAt || new Date().toISOString();
    persistSelectionState(merged);
  }

  return merged;
}

export function hydrateModelSelection(
  stored?: Partial<AuthoritativeModelSelection> | null
): AuthoritativeModelSelection {
  if (!stored || typeof stored !== 'object') {
    return getModelSelection();
  }
  const hydrated: AuthoritativeModelSelection = {
    primaryChatModel: sanitizeStoredModel(stored.primaryChatModel ?? '', 'chat'),
    backupChatModel: sanitizeStoredModel(stored.backupChatModel ?? '', 'backup'),
    backupEnabled: parseBool(stored.backupEnabled, false),
    voiceTtsModel: sanitizeStoredModel(stored.voiceTtsModel ?? '', 'tts'),
    liveVoiceModel: sanitizeStoredModel(stored.liveVoiceModel ?? '', 'live'),
    voicePersona: normalizePersona(stored.voicePersona),
    updatedAt:
      typeof stored.updatedAt === 'string' && stored.updatedAt.trim() ? stored.updatedAt : null,
  };
  persistSelectionState(hydrated);
  notifySubscribers(hydrated);
  return hydrated;
}

export function subscribeModelSelection(
  listener: (state: AuthoritativeModelSelection) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
