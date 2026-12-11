import React, { useState, useEffect } from 'react';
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
  Terminal,
  AlertCircle,
  Play,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  ShieldAlert,
  Wrench,
  KeyRound,
  Trash2,
  Database,
  Sliders,
} from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { useBrainSettings } from '../../hooks/useBrainSettings';
import { LocalConfigManager } from '../../../shared/config/local-config';
import { initVariablesStorage, subscribeVariables } from '../../services/variablesStorage';
import {
  FREE_GEMINI_CHAT_MODELS,
  FREE_GEMINI_VOICE_MODELS,
  FREE_GEMINI_LIVE_MODELS,
  ALLOWED_VOICE_PERSONAS,
  VoicePersonaId,
  AuthoritativeModelSelection,
  getModelSelection,
  saveModelSelection,
  resetModelSelection,
} from '../../../shared/config/model-selection';
import {
  isTtsModel,
  isLiveModel,
  validateModelForRole,
  ProviderHealthStatus,
} from '../../../shared/types';
import { ApiClient, ProviderTestResult, hasConfiguredBackend } from '../../services/api.client';
import { AudioPlayer } from '../../services/audioPlayer';
import { LiveVoiceDebugStats } from '../../hooks/useLiveVoice';
import {
  getNotificationPermissionState,
  NotificationPermissionState,
  requestNotificationPermission,
} from '../../services/notifications';
import { isNative } from '../../utils/platform';

export type SettingsSectionId =
  | 'ai-models'
  | 'voice-speech'
  | 'variables'
  | 'developer-tools'
  | 'memory'
  | 'general';

interface SettingsDialogProps {
  isOpen: boolean;
  initialSection?: SettingsSectionId;
  onClose: () => void;
  onClearHistory: () => void;
  liveDebugStats?: LiveVoiceDebugStats;
  onOpenTools?: () => void;
  onOpenVariables?: () => void;
}

export const SettingsDialog: React.FC<SettingsDialogProps> = ({
  isOpen,
  initialSection = 'ai-models',
  onClose,
  onClearHistory,
  liveDebugStats,
  onOpenTools,
  onOpenVariables,
}) => {
  const { providerStatus, refresh } = useBrainSettings();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [modelSel, setModelSel] = useState<AuthoritativeModelSelection>(getModelSelection);

  // Custom inputs for models not in presets
  const [customPrimaryChat, setCustomPrimaryChat] = useState('');
  const [customBackupChat, setCustomBackupChat] = useState('');
  const [customTtsModel, setCustomTtsModel] = useState('');
  const [customLiveModel, setCustomLiveModel] = useState('');

  // Testing states
  const [testingChat, setTestingChat] = useState(false);
  const [chatTestResult, setChatTestResult] = useState<ProviderTestResult | null>(null);

  const [testingTts, setTestingTts] = useState(false);
  const [ttsTestResult, setTtsTestResult] = useState<ProviderTestResult | null>(null);

  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [hasLocalGeminiKey, setHasLocalGeminiKey] = useState<boolean>(() =>
    Boolean(LocalConfigManager.getGeminiConfig().apiKey)
  );

  const [notificationStatus, setNotificationStatus] = useState<NotificationPermissionState>('default');
  const handleToggleNotifications = async () => {
    try {
      const res = await requestNotificationPermission();
      setNotificationStatus(res);
    } catch {
      // Ignore
    }
  };
  const { isInstallable, isInstalled, install } = usePWAInstall();
  const nativeMode = isNative();
  const backendConfigured = hasConfiguredBackend();

  useEffect(() => {
    if (isOpen) {
      setActiveSection(initialSection || 'ai-models');
      setModelSel(getModelSelection());
    }
  }, [isOpen, initialSection]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;
    void initVariablesStorage().then(() => {
      if (active) {
        setHasLocalGeminiKey(Boolean(LocalConfigManager.getGeminiConfig().apiKey));
      }
    });
    const unsubscribeVars = subscribeVariables(() => {
      setHasLocalGeminiKey(Boolean(LocalConfigManager.getGeminiConfig().apiKey));
    });
    void getNotificationPermissionState().then((state) => {
      if (active) setNotificationStatus(state);
    });
    return () => {
      active = false;
      unsubscribeVars();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleUpdateSelection = (updates: Partial<Omit<AuthoritativeModelSelection, 'updatedAt'>>) => {
    try {
      setModelError(null);
      const next = saveModelSelection(updates);
      setModelSel(next);
      setSavedNotice('Settings updated.');
      setTimeout(() => setSavedNotice(null), 1500);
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
    setSavedNotice('Model selections cleared.');
    setTimeout(() => setSavedNotice(null), 1500);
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

  const sections: Array<{ id: SettingsSectionId; label: string; icon: any }> = [
    { id: 'ai-models', label: 'AI Models', icon: Cpu },
    { id: 'voice-speech', label: 'Voice & Speech', icon: Volume2 },
    { id: 'variables', label: 'Variables', icon: KeyRound },
    { id: 'developer-tools', label: 'Developer Tools', icon: Terminal },
    { id: 'memory', label: 'Memory & Conversations', icon: Database },
    { id: 'general', label: 'General', icon: Sliders },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-md pt-safe pb-safe pl-safe pr-safe">
      <div className="relative w-full max-w-2xl bg-[#0f1422] border border-white/[0.08] rounded-3xl shadow-2xl overflow-hidden flex flex-col h-[90vh] sm:h-[82vh]">
        {/* Top App Bar */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 border-b border-white/[0.06] bg-[#0b0f19] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-3 flex items-center gap-1.5 rounded-xl text-xs font-medium text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
              aria-label="Back to chat"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back</span>
            </button>
            <div className="h-4 w-px bg-white/[0.08]" />
            <h2 className="font-semibold text-base text-white truncate">JEXA Settings</h2>
          </div>

          <div className="flex items-center gap-2">
            {savedNotice && (
              <span className="text-[11px] font-medium text-emerald-400 animate-fadeIn">
                {savedNotice}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white rounded-xl transition-colors cursor-pointer"
              aria-label="Close settings"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Section Navigation Tabs */}
        <div className="flex items-center gap-1.5 px-4 sm:px-6 py-2 border-b border-white/[0.06] bg-[#080b14] overflow-x-auto scrollbar-none shrink-0">
          {sections.map((s) => {
            const Icon = s.icon;
            const isActive = activeSection === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setActiveSection(s.id)}
                className={`min-h-[44px] px-3.5 rounded-xl text-xs font-medium flex items-center gap-2 transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>

        {/* Section Body */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-6 flex-1 bg-[#070a12]">
          {/* ============================================================== */}
          {/* SECTION 1: AI MODELS                                           */}
          {modelError && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{modelError}</span>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 1: AI MODELS                                           */}
          {/* ============================================================== */}
          {activeSection === 'ai-models' && (
            <div className="space-y-6">
              {/* Primary Chat Model */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                    <Cpu className="w-4 h-4 text-emerald-400" />
                    <span>Primary Gemini Chat Model</span>
                  </label>
                  <span
                    className={`text-[11px] font-mono ${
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
                        className={`min-h-[48px] px-3.5 py-2.5 rounded-2xl border text-left transition-all flex items-center justify-between gap-2 cursor-pointer ${
                          isSelected
                            ? 'border-emerald-500 bg-emerald-500/15 text-white shadow-sm'
                            : 'border-white/[0.06] bg-white/[0.02] text-slate-300 hover:border-white/[0.14]'
                        }`}
                      >
                        <span className="text-xs font-mono truncate">{m.id}</span>
                        {m.badge && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">
                            {m.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-1.5">
                  <label className="text-[11px] font-medium text-slate-400">Custom Chat Model ID</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={customPrimaryChat}
                      onChange={(e) => setCustomPrimaryChat(e.target.value)}
                      placeholder="e.g. gemini-3.8-flash"
                      className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none focus:border-emerald-500/60"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (customPrimaryChat.trim()) {
                          handleUpdateSelection({ primaryChatModel: customPrimaryChat.trim() });
                          setCustomPrimaryChat('');
                        }
                      }}
                      className="min-h-[44px] px-4 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-200 text-xs font-medium transition-colors cursor-pointer"
                    >
                      Set
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleTestPrimaryChat}
                  disabled={testingChat || !modelSel.primaryChatModel}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.10] border border-white/[0.08] text-xs font-medium text-slate-200 transition-all disabled:opacity-50 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{testingChat ? 'Testing Model...' : 'Test Primary Model Connection'}</span>
                </button>

                {chatTestResult && (
                  <div
                    className={`p-3 rounded-xl border text-xs font-mono flex items-center gap-2 ${
                      chatTestResult.success
                        ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                        : 'bg-rose-500/10 text-rose-300 border-rose-500/25'
                    }`}
                  >
                    {chatTestResult.success ? (
                      <>
                        <Check className="w-4 h-4 shrink-0 text-emerald-400" />
                        <span>Connected successfully ({chatTestResult.latencyMs}ms)</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                        <span className="break-words">{chatTestResult.error}</span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Backup Chat Model & Toggle */}
              <div className="space-y-4 pt-4 border-t border-white/[0.06]">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-xs font-semibold text-white uppercase tracking-wider">
                      Backup Chat Model &amp; Failover
                    </h3>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      When enabled, Jexa falls back to your backup model on rate limits or service errors.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={modelSel.backupEnabled}
                    onClick={() => handleUpdateSelection({ backupEnabled: !modelSel.backupEnabled })}
                    className={`w-11 h-6 rounded-full transition-colors relative p-0.5 inline-flex items-center cursor-pointer ${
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
                  <div className="space-y-3 p-4 rounded-2xl border border-white/[0.06] bg-black/30">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-slate-300">Selected Backup Model</span>
                      <span
                        className={`text-[11px] font-mono ${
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
                            className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-left transition-all flex items-center justify-between gap-2 cursor-pointer ${
                              isSelected
                                ? 'border-amber-500 bg-amber-500/15 text-white'
                                : 'border-white/[0.06] bg-white/[0.02] text-slate-300 hover:border-white/[0.1]'
                            }`}
                          >
                            <span className="text-xs font-mono truncate">{m.id}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex gap-2 pt-1">
                      <input
                        type="text"
                        value={customBackupChat}
                        onChange={(e) => setCustomBackupChat(e.target.value)}
                        placeholder="Custom backup model ID"
                        className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none focus:border-amber-500/60"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          if (customBackupChat.trim()) {
                            handleUpdateSelection({ backupChatModel: customBackupChat.trim() });
                            setCustomBackupChat('');
                          }
                        }}
                        className="min-h-[44px] px-4 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 text-amber-200 text-xs font-medium transition-colors cursor-pointer"
                      >
                        Set
                      </button>
                    </div>
                  </div>
                )}

                <div className="pt-2">
                  <button
                    type="button"
                    onClick={handleResetModels}
                    className="min-h-[44px] px-4 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-xs font-medium text-slate-300 flex items-center gap-2 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
                    <span>Clear Saved Model Selections</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 2: VOICE & SPEECH                                      */}
          {/* ============================================================== */}
          {activeSection === 'voice-speech' && (
            <div className="space-y-6">
              {/* TTS Model */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                    <Volume2 className="w-4 h-4 text-teal-400" />
                    <span>Gemini TTS Model</span>
                  </label>
                  <span
                    className={`text-[11px] font-mono ${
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
                        className={`min-h-[48px] px-3.5 py-2.5 rounded-2xl border text-left transition-all flex items-center justify-between gap-2 cursor-pointer ${
                          isSelected
                            ? 'border-teal-500 bg-teal-500/15 text-white shadow-sm'
                            : 'border-white/[0.06] bg-white/[0.02] text-slate-300 hover:border-white/[0.14]'
                        }`}
                      >
                        <span className="text-xs font-mono truncate">{m.id}</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-teal-500/15 text-teal-300 border border-teal-500/30 shrink-0">
                          {m.badge}
                        </span>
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
                    className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none focus:border-teal-500/60"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (customTtsModel.trim()) {
                        handleUpdateSelection({ voiceTtsModel: customTtsModel.trim() });
                        setCustomTtsModel('');
                      }
                    }}
                    className="min-h-[44px] px-4 rounded-xl bg-teal-500/20 hover:bg-teal-500/30 border border-teal-500/30 text-teal-200 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Set
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleTestTts}
                  disabled={testingTts || !modelSel.voiceTtsModel}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.10] border border-white/[0.08] text-xs font-medium text-slate-200 transition-all disabled:opacity-50 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-teal-400" />
                  <span>{testingTts ? 'Testing Voice...' : 'Test Voice TTS Clip'}</span>
                </button>

                {ttsTestResult && (
                  <div
                    className={`p-3 rounded-xl border text-xs font-mono flex items-center gap-2 ${
                      ttsTestResult.success
                        ? 'bg-teal-500/10 text-teal-300 border-teal-500/25'
                        : 'bg-rose-500/10 text-rose-300 border-rose-500/25'
                    }`}
                  >
                    {ttsTestResult.success ? (
                      <>
                        <Check className="w-4 h-4 shrink-0 text-teal-400" />
                        <span>TTS generated successfully ({ttsTestResult.latencyMs}ms)</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                        <span className="break-words">{ttsTestResult.error}</span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Voice Persona */}
              <div className="space-y-3 pt-4 border-t border-white/[0.06]">
                <label className="text-xs font-semibold text-white uppercase tracking-wider block">
                  Voice Persona
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'aura', name: 'Aura', desc: 'Aoede • Serene' },
                    { id: 'atlas', name: 'Atlas', desc: 'Fenrir • Direct' },
                    { id: 'lyra', name: 'Lyra', desc: 'Kore • Bright' },
                  ].map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => handleUpdateSelection({ voicePersona: v.id as VoicePersonaId })}
                      className={`min-h-[56px] p-3 rounded-2xl border text-left transition-all cursor-pointer ${
                        modelSel.voicePersona === v.id
                          ? 'border-emerald-500 bg-emerald-950/30 text-white shadow-sm ring-1 ring-emerald-500/20'
                          : 'border-white/[0.06] text-slate-400 hover:text-slate-200 bg-white/[0.02]'
                      }`}
                    >
                      <div className="font-semibold text-xs text-white mb-0.5">{v.name}</div>
                      <div className="text-[10px] text-slate-400 leading-tight">{v.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Live Voice Model */}
              <div className="space-y-3 pt-4 border-t border-white/[0.06]">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white uppercase tracking-wider">
                    Gemini Live Voice Model
                  </label>
                  <span
                    className={`text-[11px] font-mono ${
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
                        className={`min-h-[48px] px-3.5 py-2.5 rounded-2xl border text-left transition-all flex items-center justify-between gap-2 cursor-pointer ${
                          isSelected
                            ? 'border-cyan-500 bg-cyan-500/15 text-white shadow-sm'
                            : 'border-white/[0.06] bg-white/[0.02] text-slate-300 hover:border-white/[0.14]'
                        }`}
                      >
                        <span className="text-xs font-mono truncate">{m.id}</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 shrink-0">
                          {m.badge}
                        </span>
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
                    className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-black/40 border border-white/[0.1] text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none focus:border-cyan-500/60"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (customLiveModel.trim()) {
                        handleUpdateSelection({ liveVoiceModel: customLiveModel.trim() });
                        setCustomLiveModel('');
                      }
                    }}
                    className="min-h-[44px] px-4 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/30 text-cyan-200 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Set
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 3: VARIABLES                                           */}
          {/* ============================================================== */}
          {activeSection === 'variables' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-white/[0.02] border border-white/[0.08] space-y-3">
                <div className="flex items-center gap-2.5 text-white font-semibold text-sm">
                  <KeyRound className="w-5 h-5 text-cyan-400" />
                  <span>API Key &amp; Variable Configuration</span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Manage your GEMINI_API_KEY and backend service variables securely on this device.
                </p>
                {onOpenVariables && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenVariables();
                    }}
                    className="w-full min-h-[48px] flex items-center justify-center gap-2 px-4 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/30 text-cyan-200 text-xs font-semibold transition-all cursor-pointer"
                  >
                    <span>Open Variables Dashboard</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 4: DEVELOPER TOOLS                                     */}
          {/* ============================================================== */}
          {activeSection === 'developer-tools' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-white/[0.02] border border-white/[0.08] space-y-3">
                <div className="flex items-center gap-2.5 text-white font-semibold text-sm">
                  <Wrench className="w-5 h-5 text-emerald-400" />
                  <span>Tools &amp; Telemetry Dashboard</span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Inspect verified token accounting, tool execution logs, and system security status.
                </p>
                {onOpenTools && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenTools();
                    }}
                    className="w-full min-h-[48px] flex items-center justify-center gap-2 px-4 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-200 text-xs font-semibold transition-all cursor-pointer"
                  >
                    <span>Open Tools &amp; Usage Panel</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 5: MEMORY & CONVERSATIONS                              */}
          {/* ============================================================== */}
          {activeSection === 'memory' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-rose-950/20 border border-rose-500/25 space-y-3">
                <div className="flex items-center gap-2.5 text-rose-300 font-semibold text-sm">
                  <Trash2 className="w-5 h-5 text-rose-400" />
                  <span>Conversation History Management</span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Permanently clear all local chat history and cached audio from this device.
                </p>
                <button
                  type="button"
                  onClick={onClearHistory}
                  className="w-full min-h-[48px] flex items-center justify-center gap-2 px-4 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/30 text-rose-200 text-xs font-semibold transition-all cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Clear All Chat History</span>
                </button>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* SECTION 6: GENERAL                                             */}
          {/* ============================================================== */}
          {activeSection === 'general' && (
            <div className="space-y-4">
              <div className="space-y-3 p-4 rounded-2xl bg-white/[0.02] border border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-xs font-semibold text-white">Push Notifications</h3>
                    <p className="text-[11px] text-slate-400">Receive alerts when AI replies finish.</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleToggleNotifications}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-xs font-medium text-slate-200 border border-white/[0.08] cursor-pointer"
                  >
                    {notificationStatus === 'granted' ? 'Enabled' : 'Enable Notifications'}
                  </button>
                </div>

                {!nativeMode && isInstallable && !isInstalled && (
                  <div className="pt-3 border-t border-white/[0.06] flex items-center justify-between">
                    <div>
                      <h3 className="text-xs font-semibold text-white">Install App</h3>
                      <p className="text-[11px] text-slate-400">Install Jexa as a standalone PWA.</p>
                    </div>
                    <button
                      type="button"
                      onClick={install}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 text-xs font-semibold text-emerald-200 border border-emerald-500/30 cursor-pointer flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Install PWA</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
