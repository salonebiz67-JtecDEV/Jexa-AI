import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  X,
  Check,
  Bell,
  BellOff,
  Download,
  Smartphone,
  Cpu,
  Volume2,
  Sparkles,
  AlertCircle,
  Play,
  RotateCcw,
  Wrench,
  Trash2,
  Database,
  Palette,
  ChevronRight,
  HardDrive,
} from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { useBrainSettings } from '../../hooks/useBrainSettings';
import {
  FREE_GEMINI_CHAT_MODELS,
  FREE_GEMINI_VOICE_MODELS,
  FREE_GEMINI_LIVE_MODELS,
  VoicePersonaId,
  AuthoritativeModelSelection,
  getModelSelection,
  saveModelSelection,
  resetModelSelection,
} from '../../../shared/config/model-selection';
import { validateModelForRole, PersonalityStyle } from '../../../shared/types';
import { ApiClient, ProviderTestResult } from '../../services/api.client';
import { AudioPlayer } from '../../services/audioPlayer';
import { localChatDb } from '../../services/localChatDb';
import {
  getNotificationPermissionState,
  NotificationPermissionState,
  requestNotificationPermission,
} from '../../services/notifications';
import { isNative } from '../../utils/platform';

export type SettingsSectionId =
  | 'ai-models'
  | 'voice-speech'
  | 'personalization'
  | 'memory'
  | 'notifications'
  | 'appearance'
  | 'application';

export function normalizeSettingsSection(raw?: string): SettingsSectionId {
  switch (raw) {
    case 'ai-models':
    case 'voice-speech':
    case 'personalization':
    case 'memory':
    case 'notifications':
    case 'appearance':
    case 'application':
      return raw;
    case 'general':
      return 'application';
    default:
      return 'ai-models';
  }
}

interface SettingsDialogProps {
  isOpen: boolean;
  initialSection?: SettingsSectionId;
  mobileDetailOpen?: boolean;
  onMobileDetailChange?: (showDetail: boolean, section?: SettingsSectionId) => void;
  onClose: () => void;
  onClearHistory: () => Promise<void> | void;
  onOpenTools?: () => void;
}

interface CategoryMeta {
  id: SettingsSectionId;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

const SETTINGS_CATEGORIES: CategoryMeta[] = [
  {
    id: 'ai-models',
    label: 'AI & Models',
    description: 'Configure your primary Gemini chat model and automatic backup failover.',
    icon: Cpu,
  },
  {
    id: 'voice-speech',
    label: 'Voice & Speech',
    description: 'Choose Gemini text-to-speech synthesis, voice persona, and Live Voice models.',
    icon: Volume2,
  },
  {
    id: 'personalization',
    label: 'Personalization',
    description: 'Select the active companion personality preset stored in your local profile.',
    icon: Sparkles,
  },
  {
    id: 'memory',
    label: 'Memory',
    description: 'Review local conversation and voice cache usage or clear history on this device.',
    icon: Database,
  },
  {
    id: 'notifications',
    label: 'Notifications',
    description: 'Manage permission for background reply alerts and scheduled reminders.',
    icon: Bell,
  },
  {
    id: 'appearance',
    label: 'Appearance',
    description: 'Review workspace display theme configuration.',
    icon: Palette,
  },
  {
    id: 'application',
    label: 'Application',
    description: 'Install the web app, check local runtime status, and open diagnostics.',
    icon: Smartphone,
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const SettingsDialog: React.FC<SettingsDialogProps> = ({
  isOpen,
  initialSection = 'ai-models',
  mobileDetailOpen = false,
  onMobileDetailChange,
  onClose,
  onClearHistory,
  onOpenTools,
}) => {
  const { profile, presets, updatePersona, refresh } = useBrainSettings();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const nativeMode = isNative();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [internalMobileDetail, setInternalMobileDetail] = useState<boolean>(mobileDetailOpen);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );

  const [modelSel, setModelSel] = useState<AuthoritativeModelSelection>(getModelSelection);

  // Custom model inputs
  const [customPrimaryChat, setCustomPrimaryChat] = useState('');
  const [customBackupChat, setCustomBackupChat] = useState('');
  const [customTtsModel, setCustomTtsModel] = useState('');
  const [customLiveModel, setCustomLiveModel] = useState('');

  // Model test states
  const [testingChat, setTestingChat] = useState(false);
  const [chatTestResult, setChatTestResult] = useState<ProviderTestResult | null>(null);
  const [testingTts, setTestingTts] = useState(false);
  const [ttsTestResult, setTtsTestResult] = useState<ProviderTestResult | null>(null);

  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  // Notifications state
  const [notificationStatus, setNotificationStatus] =
    useState<NotificationPermissionState>('default');
  const [requestingNotification, setRequestingNotification] = useState(false);

  // Memory stats & destructive confirmation modal
  const [memoryStats, setMemoryStats] = useState<{
    conversationCount: number;
    pinnedCount: number;
    audioClipCount: number;
    audioBytes: number;
    indexedDbReady: boolean;
    loading: boolean;
  }>({
    conversationCount: 0,
    pinnedCount: 0,
    audioClipCount: 0,
    audioBytes: 0,
    indexedDbReady: true,
    loading: true,
  });
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);

  const showMobileDetail =
    onMobileDetailChange !== undefined ? mobileDetailOpen : internalMobileDetail;

  const loadDeviceStats = useCallback(async () => {
    try {
      const [dbReady, conversations, audioStats] = await Promise.all([
        localChatDb.ensureReady(),
        localChatDb.listConversations(),
        localChatDb.getAudioCacheStats(),
      ]);
      setMemoryStats({
        conversationCount: conversations.length,
        pinnedCount: conversations.filter((c) => Boolean(c.pinned)).length,
        audioClipCount: audioStats.entryCount,
        audioBytes: audioStats.totalBytes,
        indexedDbReady: dbReady,
        loading: false,
      });
    } catch {
      setMemoryStats((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia('(max-width: 767px)');
    const syncViewport = () => setIsMobileViewport(mql.matches);
    syncViewport();
    mql.addEventListener('change', syncViewport);
    return () => mql.removeEventListener('change', syncViewport);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setActiveSection(normalizeSettingsSection(initialSection));
    setInternalMobileDetail(mobileDetailOpen);
    setModelSel(getModelSelection());
    setModelError(null);
    setConfirmClearOpen(false);
    void loadDeviceStats();

    let active = true;
    void getNotificationPermissionState().then((state) => {
      if (active) setNotificationStatus(state);
    });
    return () => {
      active = false;
    };
  }, [isOpen, initialSection, mobileDetailOpen, loadDeviceStats]);

  const handleSelectCategory = (sectionId: SettingsSectionId, fromMobileList = false) => {
    setActiveSection(sectionId);
    setModelError(null);
    if (fromMobileList) {
      if (onMobileDetailChange) {
        onMobileDetailChange(true, sectionId);
      } else {
        setInternalMobileDetail(true);
      }
    }
  };

  const handleMobileBackToList = useCallback(() => {
    setModelError(null);
    if (onMobileDetailChange) {
      onMobileDetailChange(false, activeSection);
    } else {
      setInternalMobileDetail(false);
    }
  }, [onMobileDetailChange, activeSection]);

  // Android hardware back & desktop Escape key support
  useEffect(() => {
    if (!isOpen) return;

    const handleHardwareBack = (e: Event) => {
      if (confirmClearOpen) {
        e.preventDefault();
        setConfirmClearOpen(false);
        return;
      }
      if (isMobileViewport && showMobileDetail) {
        e.preventDefault();
        handleMobileBackToList();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (confirmClearOpen) {
        setConfirmClearOpen(false);
        return;
      }
      onClose();
    };

    window.addEventListener('jexa:hardware-back', handleHardwareBack);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('jexa:hardware-back', handleHardwareBack);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, confirmClearOpen, isMobileViewport, showMobileDetail, handleMobileBackToList, onClose]);

  if (!isOpen) return null;

  const flashNotice = (msg: string) => {
    setSavedNotice(msg);
    setTimeout(() => setSavedNotice(null), 1800);
  };

  const handleUpdateSelection = (updates: Partial<Omit<AuthoritativeModelSelection, 'updatedAt'>>) => {
    try {
      setModelError(null);
      const next = saveModelSelection(updates);
      setModelSel(next);
      flashNotice('Saved');
    } catch (err: any) {
      setModelError(err?.message || 'Invalid model selection.');
    }
  };

  const handleResetModels = () => {
    setModelError(null);
    const cleared = resetModelSelection();
    setModelSel(cleared);
    setChatTestResult(null);
    setTtsTestResult(null);
    flashNotice('Cleared selections');
  };

  const handleTestPrimaryChat = async () => {
    const target = modelSel.primaryChatModel;
    const check = validateModelForRole(target, 'chat');
    if (!check.valid) {
      setChatTestResult({
        success: false,
        provider: 'gemini',
        model: target,
        code: check.code,
        status: 'ERROR',
        error: check.error,
      });
      return;
    }

    setTestingChat(true);
    setChatTestResult(null);
    try {
      const res = await ApiClient.testTextProvider('gemini', check.cleaned);
      setChatTestResult(res);
      await refresh();
    } catch (err: any) {
      setChatTestResult({
        success: false,
        provider: 'gemini',
        model: target,
        code: err.code || 'UNAVAILABLE',
        status: 'UNAVAILABLE',
        error: err.message || 'Model connection test failed.',
      });
    } finally {
      setTestingChat(false);
    }
  };

  const handleTestTts = async () => {
    const target = modelSel.voiceTtsModel;
    const check = validateModelForRole(target, 'tts');
    if (!check.valid) {
      setTtsTestResult({
        success: false,
        provider: 'gemini',
        model: target,
        code: check.code,
        status: 'ERROR',
        error: check.error,
      });
      return;
    }

    setTestingTts(true);
    setTtsTestResult(null);
    try {
      const res = await ApiClient.testVoiceProvider('gemini', undefined, check.cleaned);
      setTtsTestResult(res);
      if (res.success && res.audioUrl) {
        await AudioPlayer.playUrl(res.audioUrl);
      }
      await refresh();
    } catch (err: any) {
      setTtsTestResult({
        success: false,
        provider: 'gemini',
        model: target,
        code: err.code || 'UNAVAILABLE',
        status: 'UNAVAILABLE',
        error: err.message || 'Voice TTS test failed.',
      });
    } finally {
      setTestingTts(false);
    }
  };

  const handleSelectPersona = async (personaId: PersonalityStyle) => {
    await updatePersona(personaId);
    flashNotice('Saved to profile');
  };

  const handleRequestNotifications = async () => {
    setRequestingNotification(true);
    try {
      const res = await requestNotificationPermission();
      setNotificationStatus(res);
      if (res === 'granted') {
        flashNotice('Notifications enabled');
      }
    } finally {
      setRequestingNotification(false);
    }
  };

  const handleConfirmClearHistory = async () => {
    setClearingHistory(true);
    try {
      await onClearHistory();
      setConfirmClearOpen(false);
      await loadDeviceStats();
    } finally {
      setClearingHistory(false);
    }
  };

  const activeCategoryMeta =
    SETTINGS_CATEGORIES.find((c) => c.id === activeSection) || SETTINGS_CATEGORIES[0];

  const activePersonaId = profile?.activePersonality || 'empathetic_companion';
  const activePersonaLabel = presets[activePersonaId]?.label || 'Empathetic Companion';

  const getCategorySummary = (id: SettingsSectionId): string => {
    switch (id) {
      case 'ai-models':
        return modelSel.primaryChatModel || 'Choose a model';
      case 'voice-speech': {
        const personaName =
          modelSel.voicePersona.charAt(0).toUpperCase() + modelSel.voicePersona.slice(1);
        return modelSel.voiceTtsModel ? `${personaName} · ${modelSel.voiceTtsModel}` : personaName;
      }
      case 'personalization':
        return activePersonaLabel;
      case 'memory':
        return memoryStats.loading
          ? 'Checking local storage...'
          : `${memoryStats.conversationCount} chats · ${memoryStats.audioClipCount} audio clips`;
      case 'notifications':
        return notificationStatus === 'granted'
          ? 'Allowed'
          : notificationStatus === 'denied'
          ? 'Blocked'
          : notificationStatus === 'unsupported'
          ? 'Unsupported'
          : 'Off';
      case 'appearance':
        return 'Dark Slate';
      case 'application':
        return nativeMode ? 'Android App' : isInstalled ? 'Installed PWA' : 'Web App';
    }
  };

  const renderSectionBody = () => (
    <div className="max-w-2xl space-y-7">
      {modelError && (
        <div
          role="alert"
          className="px-3.5 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/25 text-rose-200 text-xs flex items-center gap-2.5"
        >
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{modelError}</span>
        </div>
      )}

      {/* ================================================================ */}
      {/* AI & MODELS                                                      */}
      {/* ================================================================ */}
      {activeSection === 'ai-models' && (
        <div className="space-y-7">
          {/* Primary Chat Model */}
          <section className="space-y-3.5">
            <div className="flex items-baseline justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">Primary Chat Model</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Model used for conversations unless failover is triggered.
                </p>
              </div>
              <span
                className={`text-xs font-mono shrink-0 ${
                  modelSel.primaryChatModel ? 'text-emerald-400' : 'text-amber-300'
                }`}
              >
                {modelSel.primaryChatModel || 'Choose a model'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {FREE_GEMINI_CHAT_MODELS.map((m) => {
                const isSelected = modelSel.primaryChatModel === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleUpdateSelection({ primaryChatModel: m.id })}
                    className={`min-h-[48px] px-3.5 py-2.5 rounded-xl border text-left transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                      isSelected
                        ? 'border-emerald-500/70 bg-emerald-500/10 text-white'
                        : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16] hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-mono text-white truncate">{m.id}</div>
                      {m.badge && (
                        <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                          {m.badge}
                        </div>
                      )}
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-emerald-400 shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="space-y-1.5 pt-1">
              <label
                htmlFor="settings-custom-primary-chat"
                className="text-xs font-medium text-slate-300 block"
              >
                Custom Chat Model ID
              </label>
              <div className="flex gap-2">
                <input
                  id="settings-custom-primary-chat"
                  type="text"
                  value={customPrimaryChat}
                  onChange={(e) => setCustomPrimaryChat(e.target.value)}
                  placeholder="e.g. gemini-3.8-flash"
                  className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/60"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (customPrimaryChat.trim()) {
                      handleUpdateSelection({ primaryChatModel: customPrimaryChat.trim() });
                      setCustomPrimaryChat('');
                    }
                  }}
                  className="min-h-[44px] px-4 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/[0.1] text-white text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Set
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleTestPrimaryChat}
                disabled={testingChat || !modelSel.primaryChatModel}
                className="w-full sm:w-auto self-start min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.1] text-xs font-medium text-slate-100 transition-colors disabled:opacity-45 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 text-emerald-400" />
                <span>{testingChat ? 'Testing Connection...' : 'Test Primary Model Connection'}</span>
              </button>

              {chatTestResult && (
                <div
                  className={`px-3.5 py-2.5 rounded-xl border text-xs flex items-center gap-2.5 ${
                    chatTestResult.success
                      ? 'bg-emerald-500/10 text-emerald-200 border-emerald-500/25'
                      : 'bg-rose-500/10 text-rose-200 border-rose-500/25'
                  }`}
                >
                  {chatTestResult.success ? (
                    <>
                      <Check className="w-4 h-4 shrink-0 text-emerald-400" />
                      <span className="font-mono tabular-nums">
                        Connected successfully ({chatTestResult.latencyMs}ms)
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                      <span className="break-words font-mono">{chatTestResult.error}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Backup Chat Model & Failover */}
          <section className="space-y-4 pt-6 border-t border-white/[0.06]">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-white">Backup Model &amp; Failover</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Automatically retry with a backup model on rate limits or transient service errors.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={modelSel.backupEnabled}
                aria-label="Enable backup model failover"
                onClick={() => handleUpdateSelection({ backupEnabled: !modelSel.backupEnabled })}
                className={`w-11 h-6 rounded-full transition-colors relative p-0.5 inline-flex items-center shrink-0 cursor-pointer ${
                  modelSel.backupEnabled ? 'bg-emerald-500' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`w-5 h-5 rounded-full bg-white transition-transform ${
                    modelSel.backupEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {modelSel.backupEnabled && (
              <div className="space-y-3 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-300">Selected Backup Model</span>
                  <span
                    className={`text-xs font-mono ${
                      modelSel.backupChatModel ? 'text-amber-300' : 'text-slate-400'
                    }`}
                  >
                    {modelSel.backupChatModel || 'Choose a model'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {FREE_GEMINI_CHAT_MODELS.map((m) => {
                    const isSelected = modelSel.backupChatModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => handleUpdateSelection({ backupChatModel: m.id })}
                        className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-left transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                          isSelected
                            ? 'border-amber-500/70 bg-amber-500/10 text-white'
                            : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16]'
                        }`}
                      >
                        <span className="text-xs font-mono truncate">{m.id}</span>
                        {isSelected && <Check className="w-4 h-4 text-amber-400 shrink-0" />}
                      </button>
                    );
                  })}
                </div>

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customBackupChat}
                    onChange={(e) => setCustomBackupChat(e.target.value)}
                    placeholder="Custom backup model ID"
                    className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500/60"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (customBackupChat.trim()) {
                        handleUpdateSelection({ backupChatModel: customBackupChat.trim() });
                        setCustomBackupChat('');
                      }
                    }}
                    className="min-h-[44px] px-4 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/[0.1] text-white text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Set
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Reset Model Selections */}
          <section className="pt-6 border-t border-white/[0.06] flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-semibold text-white">Reset Model Selections</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Clear all saved primary, backup, TTS, and Live Voice model choices on this device.
              </p>
            </div>
            <button
              type="button"
              onClick={handleResetModels}
              className="min-h-[44px] px-4 rounded-xl bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.1] text-xs font-medium text-slate-200 inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
              <span>Clear Saved Model Selections</span>
            </button>
          </section>
        </div>
      )}

      {/* ================================================================ */}
      {/* VOICE & SPEECH                                                   */}
      {/* ================================================================ */}
      {activeSection === 'voice-speech' && (
        <div className="space-y-7">
          {/* TTS Model */}
          <section className="space-y-3.5">
            <div className="flex items-baseline justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">Gemini TTS Model</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Text-to-speech model used when reading assistant replies aloud.
                </p>
              </div>
              <span
                className={`text-xs font-mono shrink-0 ${
                  modelSel.voiceTtsModel ? 'text-teal-400' : 'text-amber-300'
                }`}
              >
                {modelSel.voiceTtsModel || 'Choose a model'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {FREE_GEMINI_VOICE_MODELS.map((m) => {
                const isSelected = modelSel.voiceTtsModel === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleUpdateSelection({ voiceTtsModel: m.id })}
                    className={`min-h-[48px] px-3.5 py-2.5 rounded-xl border text-left transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                      isSelected
                        ? 'border-teal-500/70 bg-teal-500/10 text-white'
                        : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16] hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-mono text-white truncate">{m.id}</div>
                      {m.badge && (
                        <div className="text-[11px] text-slate-400 mt-0.5 truncate">{m.badge}</div>
                      )}
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-teal-400 shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                value={customTtsModel}
                onChange={(e) => setCustomTtsModel(e.target.value)}
                placeholder="Custom TTS model ID (e.g. gemini-3.8-flash-tts)"
                className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-teal-500/60"
              />
              <button
                type="button"
                onClick={() => {
                  if (customTtsModel.trim()) {
                    handleUpdateSelection({ voiceTtsModel: customTtsModel.trim() });
                    setCustomTtsModel('');
                  }
                }}
                className="min-h-[44px] px-4 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/[0.1] text-white text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Set
              </button>
            </div>

            <button
              type="button"
              onClick={handleTestTts}
              disabled={testingTts || !modelSel.voiceTtsModel}
              className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.1] text-xs font-medium text-slate-100 transition-colors disabled:opacity-45 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 text-teal-400" />
              <span>{testingTts ? 'Testing Voice...' : 'Test Voice TTS Clip'}</span>
            </button>

            {ttsTestResult && (
              <div
                className={`px-3.5 py-2.5 rounded-xl border text-xs flex items-center gap-2.5 ${
                  ttsTestResult.success
                    ? 'bg-teal-500/10 text-teal-200 border-teal-500/25'
                    : 'bg-rose-500/10 text-rose-200 border-rose-500/25'
                }`}
              >
                {ttsTestResult.success ? (
                  <>
                    <Check className="w-4 h-4 shrink-0 text-teal-400" />
                    <span className="font-mono tabular-nums">
                      TTS generated successfully ({ttsTestResult.latencyMs}ms)
                    </span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                    <span className="break-words font-mono">{ttsTestResult.error}</span>
                  </>
                )}
              </div>
            )}
          </section>

          {/* Voice Persona */}
          <section className="space-y-3 pt-6 border-t border-white/[0.06]">
            <div>
              <h3 className="text-sm font-semibold text-white">Voice Persona</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Spoken voice character used for TTS playback and Live Voice sessions.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                { id: 'aura', name: 'Aura', desc: 'Aoede · Serene' },
                { id: 'atlas', name: 'Atlas', desc: 'Fenrir · Direct' },
                { id: 'lyra', name: 'Lyra', desc: 'Kore · Bright' },
              ].map((v) => {
                const isSelected = modelSel.voicePersona === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => handleUpdateSelection({ voicePersona: v.id as VoicePersonaId })}
                    className={`min-h-[56px] px-3.5 py-3 rounded-xl border text-left transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                      isSelected
                        ? 'border-emerald-500/70 bg-emerald-500/10 text-white'
                        : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16]'
                    }`}
                  >
                    <div>
                      <div className="font-semibold text-xs text-white">{v.name}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">{v.desc}</div>
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-emerald-400 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Live Voice Model */}
          <section className="space-y-3.5 pt-6 border-t border-white/[0.06]">
            <div className="flex items-baseline justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">Gemini Live Voice Model</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Multimodal bidirectional audio model for real-time voice conversations.
                </p>
              </div>
              <span
                className={`text-xs font-mono shrink-0 ${
                  modelSel.liveVoiceModel ? 'text-cyan-400' : 'text-amber-300'
                }`}
              >
                {modelSel.liveVoiceModel || 'Choose a model'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {FREE_GEMINI_LIVE_MODELS.map((m) => {
                const isSelected = modelSel.liveVoiceModel === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleUpdateSelection({ liveVoiceModel: m.id })}
                    className={`min-h-[48px] px-3.5 py-2.5 rounded-xl border text-left transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                      isSelected
                        ? 'border-cyan-500/70 bg-cyan-500/10 text-white'
                        : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16] hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-mono text-white truncate">{m.id}</div>
                      {m.badge && (
                        <div className="text-[11px] text-slate-400 mt-0.5 truncate">{m.badge}</div>
                      )}
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-cyan-400 shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                value={customLiveModel}
                onChange={(e) => setCustomLiveModel(e.target.value)}
                placeholder="Custom Live Voice model ID (e.g. gemini-3.8-live)"
                className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500/60"
              />
              <button
                type="button"
                onClick={() => {
                  if (customLiveModel.trim()) {
                    handleUpdateSelection({ liveVoiceModel: customLiveModel.trim() });
                    setCustomLiveModel('');
                  }
                }}
                className="min-h-[44px] px-4 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/[0.1] text-white text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Set
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ================================================================ */}
      {/* PERSONALIZATION                                                  */}
      {/* ================================================================ */}
      {activeSection === 'personalization' && (
        <div className="space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-white">Personality Preset</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Choose the conversational style stored in your local device profile.
            </p>
          </div>

          <div className="space-y-2">
            {(Object.keys(presets) as PersonalityStyle[]).map((styleKey) => {
              const preset = presets[styleKey];
              const isSelected = activePersonaId === styleKey;
              return (
                <button
                  key={styleKey}
                  type="button"
                  onClick={() => void handleSelectPersona(styleKey)}
                  className={`w-full min-h-[56px] px-4 py-3 rounded-xl border text-left transition-colors flex items-start justify-between gap-3 cursor-pointer ${
                    isSelected
                      ? 'border-emerald-500/70 bg-emerald-500/10 text-white'
                      : 'border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.16] hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-white">{preset.label}</span>
                      <span className="text-[11px] text-slate-400">· {preset.tone}</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                      {preset.description}
                    </p>
                  </div>
                  {isSelected && <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />}
                </button>
              );
            })}
          </div>

          <p className="text-[11px] text-slate-500 leading-relaxed pt-2 border-t border-white/[0.06]">
            Saved locally to IndexedDB. Fine-grained tone sliders and custom prompt behavior overrides are not yet connected to direct chat requests.
          </p>
        </div>
      )}

      {/* ================================================================ */}
      {/* MEMORY                                                           */}
      {/* ================================================================ */}
      {activeSection === 'memory' && (
        <div className="space-y-6">
          <section className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Local Storage Overview</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                All conversations, messages, and cached voice audio remain on this device.
              </p>
            </div>

            <div className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
              <div className="py-3.5 flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-white">Stored Conversations</div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Includes active and pinned chat threads
                  </div>
                </div>
                <div className="text-right font-mono text-xs text-slate-200 tabular-nums">
                  {memoryStats.loading ? '...' : `${memoryStats.conversationCount}`}
                  {!memoryStats.loading && memoryStats.pinnedCount > 0 && (
                    <span className="text-slate-500 ml-1.5">
                      ({memoryStats.pinnedCount} pinned)
                    </span>
                  )}
                </div>
              </div>

              <div className="py-3.5 flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-medium text-white">Cached TTS Audio</div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Synthesized voice clips cached for instant replay
                  </div>
                </div>
                <div className="text-right font-mono text-xs text-slate-200 tabular-nums">
                  {memoryStats.loading
                    ? '...'
                    : `${memoryStats.audioClipCount} clips · ${formatBytes(memoryStats.audioBytes)}`}
                </div>
              </div>
            </div>
          </section>

          <section className="space-y-3 pt-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-white">Clear Chat History</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Permanently remove all conversations, messages, and cached audio clips from this device.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setConfirmClearOpen(true)}
                className="min-h-[44px] px-4 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-200 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-4 h-4 text-rose-300" />
                <span>Clear All Chat History</span>
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ================================================================ */}
      {/* NOTIFICATIONS                                                    */}
      {/* ================================================================ */}
      {activeSection === 'notifications' && (
        <div className="space-y-5">
          <div className="flex items-start justify-between gap-4 py-1">
            <div className="flex items-start gap-3">
              {notificationStatus === 'granted' ? (
                <Bell className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <BellOff className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
              )}
              <div>
                <h3 className="text-sm font-semibold text-white">Background Reply &amp; Reminder Alerts</h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  {notificationStatus === 'granted'
                    ? 'Notifications are enabled for background replies and scheduled reminders.'
                    : notificationStatus === 'denied'
                    ? 'Notifications are currently blocked by your device or browser settings.'
                    : notificationStatus === 'unsupported'
                    ? 'This browser environment does not expose the Notifications API.'
                    : 'Allow notifications to receive alerts when a reply finishes in the background or a reminder triggers.'}
                </p>
                <div className="mt-2 text-[11px] font-mono text-slate-400">
                  Status:{' '}
                  <span
                    className={
                      notificationStatus === 'granted'
                        ? 'text-emerald-400'
                        : notificationStatus === 'denied'
                        ? 'text-rose-300'
                        : 'text-slate-200'
                    }
                  >
                    {notificationStatus === 'granted'
                      ? 'Enabled'
                      : notificationStatus === 'denied'
                      ? 'Blocked'
                      : notificationStatus === 'unsupported'
                      ? 'Unsupported'
                      : 'Not enabled'}
                  </span>
                </div>
              </div>
            </div>

            {notificationStatus !== 'granted' && notificationStatus !== 'unsupported' && (
              <button
                type="button"
                onClick={handleRequestNotifications}
                disabled={requestingNotification}
                className="min-h-[44px] px-4 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.12] text-xs font-medium text-white transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
              >
                {requestingNotification
                  ? 'Requesting...'
                  : notificationStatus === 'denied'
                  ? 'Retry Permission'
                  : 'Enable Notifications'}
              </button>
            )}
          </div>

          {notificationStatus === 'granted' && (
            <p className="text-[11px] text-slate-500 pt-3 border-t border-white/[0.06] leading-relaxed">
              {nativeMode
                ? 'To revoke permission, update notification access for Jexa in Android App Settings.'
                : 'To turn off notifications, update site notification permissions in your browser settings.'}
            </p>
          )}
        </div>
      )}

      {/* ================================================================ */}
      {/* APPEARANCE                                                       */}
      {/* ================================================================ */}
      {activeSection === 'appearance' && (
        <div className="space-y-5">
          <div className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
            <div className="py-3.5 flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-medium text-white">Workspace Theme</div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Active visual palette across chat, panels, and dialogs
                </div>
              </div>
              <span className="text-xs font-medium text-slate-200 shrink-0">Dark Slate</span>
            </div>
          </div>
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Jexa currently uses a single dark workspace theme. Light mode and custom theme switching are not yet implemented.
          </p>
        </div>
      )}

      {/* ================================================================ */}
      {/* APPLICATION                                                      */}
      {/* ================================================================ */}
      {activeSection === 'application' && (
        <div className="space-y-6">
          {/* App Installation */}
          {!nativeMode && (
            <section className="space-y-3">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">App Installation</h3>
                  <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                    {isInstalled
                      ? 'Jexa is currently running as an installed standalone Progressive Web App.'
                      : isInstallable
                      ? 'Install Jexa to your home screen or desktop for faster standalone access.'
                      : isIOS
                      ? 'In Safari, tap the Share button and select "Add to Home Screen".'
                      : 'Standalone browser installation appears here when prompted by your browser.'}
                  </p>
                </div>

                {isInstallable && !isInstalled && (
                  <button
                    type="button"
                    onClick={install}
                    className="min-h-[44px] px-4 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-xs font-semibold text-emerald-200 inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Install App</span>
                  </button>
                )}
              </div>
            </section>
          )}

          {/* Runtime Info */}
          <section className="space-y-2.5 pt-2 border-t border-white/[0.06]">
            <h3 className="text-sm font-semibold text-white pt-3">Runtime Information</h3>
            <div className="divide-y divide-white/[0.06] border-y border-white/[0.06]">
              <div className="py-3 flex items-center justify-between gap-4 text-xs">
                <span className="text-slate-400">Environment</span>
                <span className="font-mono text-slate-200">
                  {nativeMode ? 'Android Native (Capacitor)' : 'Web PWA'}
                </span>
              </div>
              <div className="py-3 flex items-center justify-between gap-4 text-xs">
                <span className="text-slate-400">Local Database</span>
                <span className="font-mono text-slate-200 inline-flex items-center gap-1.5">
                  <HardDrive className="w-3.5 h-3.5 text-slate-400" />
                  {memoryStats.indexedDbReady ? 'IndexedDB Ready' : 'Memory Fallback'}
                </span>
              </div>
              <div className="py-3 flex items-center justify-between gap-4 text-xs">
                <span className="text-slate-400">Architecture</span>
                <span className="font-mono text-slate-200">Serverless Client-Only</span>
              </div>
              <div className="py-3 flex items-center justify-between gap-4 text-xs">
                <span className="text-slate-400">Version</span>
                <span className="font-mono text-slate-200 tabular-nums">0.1.0</span>
              </div>
            </div>
          </section>

          {/* Tools Shortcut */}
          {onOpenTools && (
            <section className="pt-2 flex items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-white">Tools &amp; Usage Accounting</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  View provider-verified token usage logs and request errors.
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenTools}
                className="min-h-[44px] px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.1] text-xs font-medium text-slate-100 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Wrench className="w-3.5 h-3.5 text-emerald-400" />
                <span>Open Tools</span>
              </button>
            </section>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center md:p-5 bg-black/80 backdrop-blur-md pt-safe pb-safe pl-safe pr-safe"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
    >
      <div className="relative w-full h-[100dvh] md:h-[min(86vh,740px)] md:max-w-4xl bg-[#0b0f19] md:border md:border-white/[0.08] md:rounded-2xl shadow-2xl overflow-hidden flex flex-col md:flex-row">
        {/* ============================================================== */}
        {/* DESKTOP SIDEBAR (md+)                                          */}
        {/* ============================================================== */}
        <aside className="hidden md:flex md:w-60 lg:w-64 shrink-0 flex-col bg-[#090d16] border-r border-white/[0.06]">
          <div className="px-5 py-4 border-b border-white/[0.06] flex items-center justify-between">
            <h2 className="text-base font-semibold text-white tracking-tight">Settings</h2>
          </div>

          <nav className="flex-1 p-2.5 space-y-1 overflow-y-auto" aria-label="Settings categories">
            {SETTINGS_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const isActive = activeSection === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => handleSelectCategory(cat.id, false)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-full min-h-[44px] px-3 rounded-xl text-left text-[13px] font-medium flex items-center gap-3 transition-colors cursor-pointer whitespace-nowrap ${
                    isActive
                      ? 'bg-white/[0.09] text-white'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      isActive ? 'text-emerald-400' : 'text-slate-400'
                    }`}
                  />
                  <span className="truncate">{cat.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* ============================================================== */}
        {/* MOBILE: COMPACT CATEGORY LIST (< md when !showMobileDetail)    */}
        {/* ============================================================== */}
        <div
          className={`flex-1 flex flex-col min-h-0 bg-[#0b0f19] md:hidden ${
            showMobileDetail ? 'hidden' : 'flex'
          }`}
        >
          <header className="px-4 py-3 border-b border-white/[0.06] flex items-center justify-between shrink-0 bg-[#090d16]">
            <h2 className="text-base font-semibold text-white tracking-tight">Settings</h2>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white rounded-xl transition-colors cursor-pointer"
              aria-label="Close settings"
            >
              <X className="w-5 h-5" />
            </button>
          </header>

          <nav className="flex-1 overflow-y-auto divide-y divide-white/[0.06] px-2 py-1" aria-label="Settings categories">
            {SETTINGS_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => handleSelectCategory(cat.id, true)}
                  className="w-full min-h-[60px] px-3 py-3 flex items-center justify-between gap-3 text-left hover:bg-white/[0.04] rounded-xl transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-white/[0.04] border border-white/[0.06] flex items-center justify-center shrink-0">
                      <Icon className="w-4 h-4 text-slate-300" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-white">{cat.label}</div>
                      <div className="text-xs text-slate-400 truncate mt-0.5">
                        {getCategorySummary(cat.id)}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
                </button>
              );
            })}
          </nav>
        </div>

        {/* ============================================================== */}
        {/* CONTENT AREA (Desktop always, Mobile when showMobileDetail)    */}
        {/* ============================================================== */}
        <main
          className={`flex-1 flex flex-col min-w-0 min-h-0 bg-[#070a12] ${
            showMobileDetail ? 'flex' : 'hidden md:flex'
          }`}
        >
          {/* Category Header */}
          <header className="px-4 md:px-7 py-3.5 md:py-4 border-b border-white/[0.06] flex items-center justify-between gap-3 shrink-0 bg-[#090d16]/70">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={handleMobileBackToList}
                className="md:hidden min-h-[44px] min-w-[44px] -ml-2 flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer shrink-0"
                aria-label="Back to settings categories"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-white truncate">
                  {activeCategoryMeta.label}
                </h3>
                <p className="hidden sm:block text-xs text-slate-400 truncate mt-0.5">
                  {activeCategoryMeta.description}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {savedNotice && (
                <span className="text-xs font-medium text-emerald-400 animate-fadeIn whitespace-nowrap">
                  {savedNotice}
                </span>
              )}
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/[0.06] rounded-xl transition-colors cursor-pointer"
                aria-label="Close settings"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </header>

          {/* Scrollable Settings Panel */}
          <div className="flex-1 overflow-y-auto px-4 md:px-7 py-5 md:py-6">
            {renderSectionBody()}
          </div>
        </main>

        {/* ============================================================== */}
        {/* EXPLICIT CLEAR HISTORY CONFIRMATION PROMPT                     */}
        {/* ============================================================== */}
        {confirmClearOpen && (
          <div
            className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="clear-history-confirm-title"
          >
            <div className="w-full max-w-sm rounded-2xl bg-[#0f1422] border border-white/[0.1] shadow-2xl p-5 space-y-4">
              <div className="space-y-1.5">
                <h4 id="clear-history-confirm-title" className="text-sm font-semibold text-white">
                  Clear all chat history?
                </h4>
                <p className="text-xs text-slate-400 leading-relaxed">
                  This permanently deletes all local conversations, messages, and cached TTS audio clips from this device. This cannot be undone.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setConfirmClearOpen(false)}
                  disabled={clearingHistory}
                  className="min-h-[44px] px-4 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmClearHistory}
                  disabled={clearingHistory}
                  className="min-h-[44px] px-4 rounded-xl bg-rose-500/85 hover:bg-rose-500 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {clearingHistory ? 'Clearing...' : 'Delete History'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
