import React, { useState, useEffect } from 'react';
import {
  ArrowLeft,
  KeyRound,
  Eye,
  EyeOff,
  Pencil,
  Trash2,
  X,
  ShieldCheck,
  AlertTriangle,
  Check,
  CheckCircle2,
  XCircle,
  Loader2,
  Lock,
  FlaskConical,
  Info,
  Server,
  WifiOff,
} from 'lucide-react';
import {
  PredefinedVariableEntry,
  deletePredefinedVariableValue,
  getPredefinedVariableEntries,
  getVariablesStorageMode,
  initVariablesStorage,
  savePredefinedVariableValue,
  subscribeVariables,
  testPredefinedVariable,
} from '../../services/variablesStorage';
import { PredefinedVariableKey } from '../../config/predefinedVariables';
import { showToast } from '../../services/toast';

interface VariablesPanelProps {
  onBack: () => void;
}

const STATUS_BADGE_MAP = {
  not_configured: {
    label: 'Not configured',
    className: 'bg-slate-500/10 border-white/[0.1] text-slate-400',
    dotClass: 'bg-slate-500',
  },
  saved: {
    label: 'Saved',
    className: 'bg-cyan-500/10 border-cyan-500/25 text-cyan-300',
    dotClass: 'bg-cyan-400',
  },
  testing: {
    label: 'Testing',
    className: 'bg-indigo-500/10 border-indigo-500/30 text-indigo-300',
    dotClass: 'bg-indigo-400',
  },
  verified: {
    label: 'Verified',
    className: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300',
    dotClass: 'bg-emerald-400',
  },
  invalid: {
    label: 'Invalid',
    className: 'bg-rose-500/10 border-rose-500/30 text-rose-300',
    dotClass: 'bg-rose-400',
  },
  connected: {
    label: 'Connected',
    className: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300',
    dotClass: 'bg-emerald-400',
  },
  unavailable: {
    label: 'Unavailable',
    className: 'bg-amber-500/10 border-amber-500/30 text-amber-300',
    dotClass: 'bg-amber-400',
  },
  error: {
    label: 'Error',
    className: 'bg-rose-500/10 border-rose-500/30 text-rose-300',
    dotClass: 'bg-rose-400',
  },
} as const;

export const VariablesPanel: React.FC<VariablesPanelProps> = ({ onBack }) => {
  const [entries, setEntries] = useState<PredefinedVariableEntry[]>(() =>
    getPredefinedVariableEntries()
  );
  const [storageMode, setStorageMode] = useState(() => getVariablesStorageMode());
  const [loading, setLoading] = useState(true);
  const [revealedKeys, setRevealedKeys] = useState<Set<PredefinedVariableKey>>(() => new Set());

  // Edit Modal state (value-only editor for a predefined variable)
  const [editingEntry, setEditingEntry] = useState<PredefinedVariableEntry | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [showDraftValue, setShowDraftValue] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Delete Confirmation Modal state
  const [deleteTarget, setDeleteTarget] = useState<PredefinedVariableEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let active = true;
    void initVariablesStorage().then(() => {
      if (!active) return;
      setEntries(getPredefinedVariableEntries());
      setStorageMode(getVariablesStorageMode());
      setLoading(false);
    });

    const unsubscribe = subscribeVariables(() => {
      setEntries(getPredefinedVariableEntries());
      setStorageMode(getVariablesStorageMode());
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Android Hardware Back closes open modals cleanly before navigating away
  useEffect(() => {
    const handleHardwareBack = (e: Event) => {
      if (deleteTarget) {
        e.preventDefault();
        setDeleteTarget(null);
        return;
      }
      if (editingEntry) {
        e.preventDefault();
        setEditingEntry(null);
        setDraftValue('');
      }
    };
    window.addEventListener('jexa:hardware-back', handleHardwareBack);
    return () => window.removeEventListener('jexa:hardware-back', handleHardwareBack);
  }, [deleteTarget, editingEntry]);

  const toggleRevealKey = (key: PredefinedVariableKey) => {
    setRevealedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const openEditModal = (entry: PredefinedVariableEntry) => {
    setEditingEntry(entry);
    setDraftValue(entry.value || '');
    setShowDraftValue(false);
    setFormError(null);
  };

  const handleSaveValue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingEntry) return;
    setFormError(null);

    if (!draftValue || draftValue.trim().length === 0) {
      setFormError(
        editingEntry.kind === 'url'
          ? 'Paste a valid http:// or https:// server URL.'
          : 'Paste a valid API key value.'
      );
      return;
    }

    setSaving(true);
    try {
      await savePredefinedVariableValue(editingEntry.key, draftValue);
      const savedLabel = editingEntry.friendlyName;
      setEditingEntry(null);
      setDraftValue('');
      setShowDraftValue(false);
      showToast(`${savedLabel} saved locally`, 'success');
    } catch (err: any) {
      setFormError(err?.message || 'Unable to save value.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deletePredefinedVariableValue(deleteTarget.key);
      setRevealedKeys((prev) => {
        const next = new Set(prev);
        next.delete(deleteTarget.key);
        return next;
      });
      showToast(
        `${deleteTarget.friendlyName} ${deleteTarget.kind === 'url' ? 'cleared' : 'removed'}`,
        'info'
      );
      setDeleteTarget(null);
    } catch {
      showToast('Could not remove configuration.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleTestKey = async (entry: PredefinedVariableEntry) => {
    const result = await testPredefinedVariable(entry.key);
    if (result.valid) {
      showToast(result.message, 'success');
    } else {
      showToast(result.message, 'error');
    }
  };

  const storageLabel =
    storageMode === 'android_keystore'
      ? 'Android Keystore (Device Encrypted)'
      : storageMode === 'web_local_storage'
      ? 'Local Device Storage'
      : 'Session Memory Fallback';

  const configuredCount = entries.filter((e) => e.configured).length;

  return (
    <div className="flex-1 flex flex-col h-full bg-[#07090e] overflow-hidden">
      {/* Header */}
      <header className="shrink-0 border-b border-white/[0.07] bg-[#090d16] pt-safe pl-safe pr-safe">
        <div className="flex items-center justify-between h-14 px-3 sm:px-5 gap-2">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onBack}
              className="min-h-[44px] px-2.5 flex items-center gap-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              aria-label="Back to chat"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back</span>
            </button>
            <div className="h-4 w-px bg-white/[0.08] shrink-0" />
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-white truncate">API Keys & Variables</h1>
            </div>
          </div>

          <div className="px-2.5 py-1.5 rounded-lg bg-[#0b101b] border border-white/[0.08] text-[11px] font-mono tabular-nums text-slate-300 shrink-0">
            {configuredCount}/{entries.length} configured
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto scrollbar-none p-3 sm:p-5 pb-safe pl-safe pr-safe">
        <div className="max-w-3xl mx-auto space-y-4 pb-10">
          {/* Storage Mode & Model Rule Banner */}
          <div className="p-3.5 rounded-xl bg-[#0b101b] border border-white/[0.08] space-y-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
                <Lock className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">{storageLabel}</div>
                <div className="text-[11px] text-slate-400 leading-relaxed">
                  API keys stay exclusively on your device and are sent directly from your browser or phone to the selected provider.
                </div>
              </div>
            </div>

            <div className="pt-2 border-t border-white/[0.06] flex items-start gap-2 text-[11px] text-slate-400">
              <Info className="w-3.5 h-3.5 text-cyan-400 shrink-0 mt-0.5" />
              <span>
                Only provider API keys are configured here. Choose your Gemini chat, voice TTS, and live models inside <span className="text-slate-200 font-medium">Settings</span>.
              </span>
            </div>
          </div>

          {/* Predefined API Key Cards */}
          {loading ? (
            <div className="py-12 text-center text-xs text-slate-400">
              Loading device API keys…
            </div>
          ) : (
            <div className="space-y-3">
              {entries.map((item) => {
                const isUrl = item.kind === 'url';
                const isRevealed = isUrl || revealedKeys.has(item.key);
                const isTesting = item.status === 'testing';
                const badge = STATUS_BADGE_MAP[item.status] || STATUS_BADGE_MAP.not_configured;
                const showFailureNotice =
                  (item.status === 'invalid' ||
                    item.status === 'unavailable' ||
                    item.status === 'error') &&
                  Boolean(item.lastError);

                return (
                  <div
                    key={item.key}
                    className="p-4 rounded-xl bg-[#0b101b] border border-white/[0.08] hover:border-white/[0.14] transition-colors space-y-3"
                  >
                    {/* Top Row: Friendly Name + Status */}
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          {isUrl ? (
                            <Server className="w-4 h-4 text-cyan-400 shrink-0" />
                          ) : (
                            <KeyRound className="w-4 h-4 text-emerald-400 shrink-0" />
                          )}
                          <h2 className="text-sm font-semibold text-white">
                            {item.friendlyName}
                          </h2>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                              item.required
                                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                                : 'bg-white/[0.04] border-white/[0.08] text-slate-400'
                            }`}
                          >
                            {item.required ? 'Required' : 'Optional'}
                          </span>
                        </div>

                        <div className="text-[11px] font-mono text-slate-400">
                          {item.key}
                        </div>
                      </div>

                      <div
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium shrink-0 ${badge.className}`}
                      >
                        {isTesting ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : item.status === 'verified' || item.status === 'connected' ? (
                          <CheckCircle2 className="w-3 h-3" />
                        ) : item.status === 'unavailable' ? (
                          <WifiOff className="w-3 h-3" />
                        ) : item.status === 'invalid' || item.status === 'error' ? (
                          <XCircle className="w-3 h-3" />
                        ) : (
                          <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`} />
                        )}
                        <span>{badge.label}</span>
                      </div>
                    </div>

                    <p className="text-xs text-slate-400 leading-relaxed">
                      {item.description}
                    </p>

                    {/* Value Box (when configured) */}
                    {item.configured ? (
                      <div className="p-2.5 rounded-lg bg-black/40 border border-white/[0.07] space-y-1">
                        {isRevealed ? (
                          <div
                            className={`font-mono text-xs break-all select-all ${
                              isUrl ? 'text-cyan-300' : 'text-emerald-300'
                            }`}
                          >
                            {item.value}
                          </div>
                        ) : (
                          <div className="font-mono text-xs text-slate-400 flex items-center gap-2">
                            <span className="tracking-widest">••••••••••••</span>
                            <span className="text-[10px] text-slate-500 tabular-nums">
                              · {item.value.length} chars
                            </span>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="px-3 py-2 rounded-lg bg-black/25 border border-dashed border-white/[0.08] text-[11px] text-slate-500">
                        {isUrl ? 'No server URL saved on this device yet. ' : 'No key saved on this device yet. '}
                        {item.docsHint}
                      </div>
                    )}

                    {/* Last Test Error / Unavailable Notice */}
                    {showFailureNotice && (
                      <div
                        className={`p-2.5 rounded-lg border text-[11px] flex items-start gap-2 ${
                          item.status === 'unavailable'
                            ? 'bg-amber-500/10 border-amber-500/25 text-amber-300'
                            : 'bg-rose-500/10 border-rose-500/25 text-rose-300'
                        }`}
                      >
                        <AlertTriangle
                          className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                            item.status === 'unavailable' ? 'text-amber-400' : 'text-rose-400'
                          }`}
                        />
                        <span>{item.lastError}</span>
                      </div>
                    )}

                    {/* Action Row */}
                    <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                      <div className="text-[10px] text-slate-500">
                        {item.lastTestedAt && item.status !== 'not_configured'
                          ? `Last checked ${new Date(item.lastTestedAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}`
                          : item.configured
                          ? 'Saved locally'
                          : isUrl
                          ? 'Click Edit to paste backend URL'
                          : 'Click Edit to paste key'}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {item.configured && !isUrl && (
                          <button
                            type="button"
                            onClick={() => toggleRevealKey(item.key)}
                            aria-label={
                              isRevealed
                                ? `Hide value for ${item.friendlyName}`
                                : `Reveal value for ${item.friendlyName}`
                            }
                            className="min-h-[38px] px-2.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-[11px] font-medium text-slate-300 hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                          >
                            {isRevealed ? (
                              <>
                                <EyeOff className="w-3.5 h-3.5" />
                                <span>Hide</span>
                              </>
                            ) : (
                              <>
                                <Eye className="w-3.5 h-3.5" />
                                <span>Reveal</span>
                              </>
                            )}
                          </button>
                        )}

                        {item.configured && item.supportsTest && (
                          <button
                            type="button"
                            disabled={isTesting}
                            onClick={() => void handleTestKey(item)}
                            className="min-h-[38px] px-2.5 rounded-lg bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/25 text-[11px] font-medium text-cyan-300 flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                          >
                            {isTesting ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <FlaskConical className="w-3.5 h-3.5" />
                            )}
                            <span>
                              {isTesting
                                ? 'Testing…'
                                : isUrl
                                ? 'Test Connection'
                                : 'Test'}
                            </span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => openEditModal(item)}
                          className="min-h-[38px] px-3 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-[11px] font-semibold text-emerald-300 flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>

                        {item.configured && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(item)}
                            aria-label={isUrl ? `Clear ${item.friendlyName}` : `Delete ${item.friendlyName}`}
                            title={isUrl ? 'Clear URL' : 'Delete key'}
                            className="min-h-[38px] px-2.5 rounded-lg bg-white/[0.03] hover:bg-rose-500/15 border border-white/[0.08] hover:border-rose-500/30 text-[11px] font-medium text-slate-400 hover:text-rose-300 flex items-center gap-1 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span className="hidden sm:inline">{isUrl ? 'Clear' : 'Delete'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Edit Predefined API Key Modal (Value-only, no variable name input) */}
      {editingEntry && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm pt-safe pb-safe pl-safe pr-safe"
          onClick={() => {
            setEditingEntry(null);
            setDraftValue('');
          }}
        >
          <div
            className="w-full max-w-md bg-[#0d121f] border border-white/[0.1] rounded-2xl shadow-2xl p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <h2 className="text-sm font-semibold text-white truncate">
                  {editingEntry.friendlyName}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  setEditingEntry(null);
                  setDraftValue('');
                }}
                aria-label="Close modal"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-400 hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-3 py-2 rounded-xl bg-black/35 border border-white/[0.07] flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-slate-200">{editingEntry.key}</span>
              <span className="text-[10px] text-slate-400">
                {editingEntry.required ? 'Required' : 'Optional'}
              </span>
            </div>

            <form onSubmit={handleSaveValue} className="space-y-3.5">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label htmlFor="jexa-var-value" className="block text-[11px] font-medium text-slate-300">
                    {editingEntry.kind === 'url' ? 'Backend Base URL' : 'API Key Value'}
                  </label>
                  {editingEntry.kind !== 'url' && (
                    <button
                      type="button"
                      onClick={() => setShowDraftValue((v) => !v)}
                      className="text-[11px] text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer py-1 px-1.5"
                    >
                      {showDraftValue ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      <span>{showDraftValue ? 'Hide' : 'Reveal'}</span>
                    </button>
                  )}
                </div>
                {editingEntry.kind === 'url' ? (
                  <input
                    id="jexa-var-value"
                    type="url"
                    autoComplete="url"
                    spellCheck={false}
                    autoFocus
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    placeholder={editingEntry.placeholder}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-black/50 border border-white/[0.1] text-xs font-mono text-white placeholder-slate-600 focus:outline-none focus:border-cyan-500"
                  />
                ) : showDraftValue ? (
                  <textarea
                    id="jexa-var-value"
                    rows={3}
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    placeholder={editingEntry.placeholder}
                    className="w-full px-3 py-2.5 rounded-xl bg-black/50 border border-white/[0.1] text-xs font-mono text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500 resize-y"
                  />
                ) : (
                  <input
                    id="jexa-var-value"
                    type="password"
                    autoComplete="new-password"
                    autoFocus
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    placeholder={editingEntry.placeholder}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-black/50 border border-white/[0.1] text-xs font-mono text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                  />
                )}
              </div>

              <p className="text-[11px] text-slate-400">{editingEntry.docsHint}</p>

              {formError && (
                <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-[11px] text-rose-300">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setEditingEntry(null);
                    setDraftValue('');
                  }}
                  className="min-h-[44px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-xs font-medium text-slate-300 cursor-pointer whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="min-h-[44px] px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Check className="w-4 h-4" />
                  <span>{saving ? 'Saving…' : 'Save Locally'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete / Clear Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm pt-safe pb-safe pl-safe pr-safe"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="w-full max-w-sm bg-[#0d121f] border border-white/[0.1] rounded-2xl shadow-2xl p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white">
                  {deleteTarget.kind === 'url'
                    ? `Clear ${deleteTarget.friendlyName}?`
                    : `Delete ${deleteTarget.friendlyName}?`}
                </h3>
                <p className="text-[11px] text-slate-400">
                  {deleteTarget.kind === 'url'
                    ? 'Removes this backend URL from device storage. Core Gemini AI chat continues working normally.'
                    : 'Removes this key from device storage. You can re-add it anytime.'}
                </p>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-black/40 border border-white/[0.06] text-xs font-mono text-slate-200 truncate">
              {deleteTarget.key}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="min-h-[44px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-xs font-medium text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                className="min-h-[44px] px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                {deleting
                  ? 'Removing…'
                  : deleteTarget.kind === 'url'
                  ? 'Clear URL'
                  : 'Delete Key'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
