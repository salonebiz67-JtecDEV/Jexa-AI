import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Mic, MicOff, X, AlertCircle, RefreshCw, Terminal } from 'lucide-react';
import {
  LiveVoiceStatus,
  LiveVoiceDebugStats,
  LiveSaveMode,
} from '../../hooks/useLiveVoice';
import { VoiceOrbCanvas } from './VoiceOrbCanvas';

interface LiveVoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  status: LiveVoiceStatus;
  volume: number;
  frequencyData: Uint8Array | null;
  aiSpeakingPower?: number;
  liveTranscript: string;
  lastAiResponse: string;
  errorMessage: string | null;
  isMuted: boolean;
  onToggleMute: () => void;
  onInterrupt?: () => void;
  onRetry?: () => void;
  debugStats?: LiveVoiceDebugStats;
  saveMode?: LiveSaveMode;
  onChangeSaveMode?: (mode: LiveSaveMode) => void;
}

export const LiveVoiceModal: React.FC<LiveVoiceModalProps> = ({
  isOpen,
  onClose,
  status,
  volume,
  frequencyData,
  aiSpeakingPower = 0,
  liveTranscript,
  lastAiResponse,
  errorMessage,
  isMuted,
  onToggleMute,
  onInterrupt,
  onRetry,
  debugStats,
  saveMode = 'save',
  onChangeSaveMode,
}) => {
  const [showDebugHud, setShowDebugHud] = React.useState(false);

  if (!isOpen) return null;

  const getStatusText = () => {
    switch (status) {
      case 'connecting':
        return 'Connecting Gemini Live...';
      case 'reconnecting':
        return 'Reconnecting live audio...';
      case 'processing':
        return 'Thinking...';
      case 'speaking':
        return 'JEXA is speaking';
      case 'muted':
        return 'Microphone muted';
      case 'error':
        return errorMessage || 'Live connection error';
      case 'listening':
      default:
        return 'Listening live...';
    }
  };

  const getStatusBadgeStyle = () => {
    switch (status) {
      case 'speaking':
        return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20';
      case 'processing':
        return 'bg-amber-500/10 text-amber-300 border-amber-500/20';
      case 'reconnecting':
        return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
      case 'muted':
        return 'bg-slate-800 text-slate-400 border-slate-700';
      case 'error':
        return 'bg-rose-500/10 text-rose-300 border-rose-500/20';
      case 'connecting':
        return 'bg-cyan-500/10 text-cyan-300 border-cyan-500/20';
      case 'listening':
      default:
        return 'bg-white/[0.04] text-slate-300 border-white/[0.08]';
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.96 }}
        transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
        className="fixed inset-0 z-50 flex flex-col bg-[#05070c] text-slate-100 select-none overflow-hidden touch-none"
      >
        {/* Subtle Ambient Background Gradient */}
        <div className="absolute inset-0 bg-radial from-emerald-950/15 via-transparent to-transparent pointer-events-none" />

        {/* Header */}
        <header className="relative z-10 flex items-center justify-between px-4 sm:px-5 py-3 sm:py-4 border-b border-white/[0.04] shrink-0 pt-safe pl-safe pr-safe gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-2 h-2 rounded-full transition-colors shrink-0 ${
                status === 'error'
                  ? 'bg-rose-500'
                  : status === 'reconnecting'
                  ? 'bg-amber-400 animate-ping'
                  : status === 'speaking'
                  ? 'bg-emerald-400 animate-pulse'
                  : status === 'connecting'
                  ? 'bg-cyan-400 animate-pulse'
                  : 'bg-emerald-500'
              }`}
            />
            <span className="font-semibold text-xs tracking-wider text-slate-300 uppercase truncate">
              JEXA LIVE
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {onChangeSaveMode && (
              <div
                className="inline-flex p-0.5 rounded-lg bg-white/[0.04] border border-white/[0.08]"
                role="group"
                aria-label="Conversation save mode"
              >
                <button
                  type="button"
                  onClick={() => onChangeSaveMode('save')}
                  className={`px-2 py-1 rounded-md text-[10px] font-medium transition-colors cursor-pointer ${
                    saveMode === 'save'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Save Chat
                </button>
                <button
                  type="button"
                  onClick={() => onChangeSaveMode('temporary')}
                  className={`px-2 py-1 rounded-md text-[10px] font-medium transition-colors cursor-pointer ${
                    saveMode === 'temporary'
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Temp
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowDebugHud((prev) => !prev)}
              className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full transition-colors cursor-pointer ${
                showDebugHud
                  ? 'text-emerald-400 bg-emerald-500/15 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-white hover:bg-white/[0.06]'
              }`}
              aria-label="Toggle Live diagnostics"
              title="Toggle Live diagnostics"
            >
              <Terminal className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-slate-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
              aria-label="Exit Live mode"
              title="Exit Live mode"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </header>

        {/* Real-time Diagnostics HUD Overlay (Collapsible) */}
        {showDebugHud && debugStats && (
          <div className="relative z-20 px-4 py-2.5 bg-black/85 border-b border-white/[0.08] backdrop-blur-md">
            <div className="max-w-lg mx-auto grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px] font-mono">
              <div className="bg-white/[0.03] p-1.5 rounded border border-white/[0.04]">
                <span className="text-slate-500 block text-[9px]">Live Model</span>
                <span className="text-emerald-400 font-semibold truncate block" title={debugStats.liveModel}>
                  {debugStats.liveModel}
                </span>
              </div>
              <div className="bg-white/[0.03] p-1.5 rounded border border-white/[0.04]">
                <span className="text-slate-500 block text-[9px]">Transport / IO</span>
                <span className="text-teal-400 font-semibold">
                  {debugStats.transport === 'backend_ws' ? 'WS Bridge' : 'Direct'} · {debugStats.inputAudioStatus}
                </span>
              </div>
              <div className="bg-white/[0.03] p-1.5 rounded border border-white/[0.04]">
                <span className="text-slate-500 block text-[9px]">Connect Latency</span>
                <span className="text-slate-200">
                  {debugStats.connectionLatencyMs || 0}ms
                  {debugStats.reconnectCount > 0 ? ` · ${debugStats.reconnectCount}x reconn` : ''}
                </span>
              </div>
              <div className="bg-white/[0.03] p-1.5 rounded border border-white/[0.04]">
                <span className="text-slate-500 block text-[9px]">Tokens</span>
                <span className="text-amber-300">
                  {debugStats.verifiedTokens > 0
                    ? `${debugStats.verifiedTokens.toLocaleString()} ver`
                    : `~${debugStats.approximateTokens || 0} est`}
                </span>
              </div>
            </div>
            {debugStats.lastError && (
              <div className="max-w-lg mx-auto mt-1.5 text-[10px] font-mono text-rose-400 truncate">
                Last Error: {debugStats.lastError}
              </div>
            )}
          </div>
        )}

        {/* Central Voice Visualization Space */}
        <main className="relative z-10 flex-1 flex flex-col items-center justify-center px-4 py-6 max-w-lg mx-auto w-full text-center">
          <div className="my-auto flex flex-col items-center justify-center">
            <VoiceOrbCanvas
              status={status === 'reconnecting' ? 'connecting' : status}
              volume={volume}
              frequencyData={frequencyData}
              aiSpeakingPower={aiSpeakingPower}
              size={280}
            />

            {/* Dynamic Status Indicator */}
            <div className="mt-6 flex flex-col items-center gap-2">
              <div
                className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-xs font-medium transition-all ${getStatusBadgeStyle()}`}
              >
                {status === 'error' ? (
                  <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                ) : status === 'processing' || status === 'reconnecting' ? (
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping" />
                ) : status === 'speaking' ? (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                )}
                <span>{getStatusText()}</span>
              </div>

              {/* Interruption Hint if speaking */}
              {status === 'speaking' && (
                <button
                  type="button"
                  onClick={onInterrupt}
                  className="text-[11px] text-slate-400 hover:text-slate-200 transition-colors underline underline-offset-2 decoration-slate-600 cursor-pointer"
                >
                  Tap or speak to interrupt
                </button>
              )}

              {/* Error Retry Option */}
              {status === 'error' && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.12] text-xs text-white transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Try Again</span>
                </button>
              )}
            </div>

            {/* Real Transcribed Audio or AI Response */}
            <div className="min-h-[52px] max-h-32 mt-5 overflow-y-auto px-4 text-center space-y-1">
              {liveTranscript ? (
                <p className="text-xs text-slate-300 italic transition-opacity">
                  "{liveTranscript}"
                </p>
              ) : null}
              {lastAiResponse && (status === 'speaking' || !liveTranscript) ? (
                <p className="text-xs sm:text-sm text-slate-200 line-clamp-3 leading-relaxed">
                  {lastAiResponse}
                </p>
              ) : null}
            </div>
          </div>
        </main>

        {/* Minimal Bottom Action Bar */}
        <footer className="relative z-10 border-t border-white/[0.06] bg-[#07090e]/95 backdrop-blur-md px-6 py-3 sm:py-4 shrink-0 pb-safe pl-safe pr-safe">
          <div className="max-w-md mx-auto flex items-center justify-around gap-6">
            {/* Mute Button */}
            <button
              type="button"
              onClick={onToggleMute}
              className={`flex flex-col items-center gap-1.5 min-h-[48px] min-w-[56px] text-xs font-medium transition-colors cursor-pointer ${
                isMuted
                  ? 'text-rose-400 hover:text-rose-300'
                  : 'text-slate-400 hover:text-white'
              }`}
              aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
            >
              <div
                className={`w-11 h-11 rounded-full flex items-center justify-center transition-all ${
                  isMuted
                    ? 'bg-rose-500/15 border border-rose-500/30'
                    : 'bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08]'
                }`}
              >
                {isMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
              </div>
              <span className="text-[11px]">{isMuted ? 'Unmute' : 'Mute'}</span>
            </button>

            {/* End Live Button */}
            <button
              type="button"
              onClick={onClose}
              className="flex flex-col items-center gap-1.5 min-h-[48px] min-w-[56px] text-xs font-medium text-slate-400 hover:text-white transition-colors cursor-pointer"
              aria-label="End Live session"
            >
              <div className="w-11 h-11 rounded-full bg-rose-600/90 hover:bg-rose-500 flex items-center justify-center text-white shadow-lg transition-transform active:scale-95">
                <X className="w-5 h-5" />
              </div>
              <span className="text-[11px]">End Live</span>
            </button>
          </div>
        </footer>
      </motion.div>
    </AnimatePresence>
  );
};
