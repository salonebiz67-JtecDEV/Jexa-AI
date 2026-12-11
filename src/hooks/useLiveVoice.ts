import { useState, useEffect, useRef, useCallback } from 'react';
import { validateModelForRole } from '../../shared/types/provider';
import { getModelSelection, subscribeModelSelection } from '../../shared/config/model-selection';
import {
  GeminiLiveClient,
  LiveTransportMode,
  LiveUsageSnapshot,
} from '../services/liveVoiceClient';
import { safeStorage } from '../services/storage';
import { localChatDb } from '../services/localChatDb';
import { showToast } from '../services/toast';
import {
  LIVE_INPUT_SAMPLE_RATE,
  LIVE_OUTPUT_SAMPLE_RATE,
  base64ToInt16Pcm,
  computeRms,
  float32ToInt16Pcm,
  int16ToBase64,
  int16ToFloat32,
  resampleFloat32,
} from '../utils/pcmAudio';
import { isNative } from '../utils/platform';

export type LiveVoiceStatus =
  | 'idle'
  | 'connecting'
  | 'reconnecting'
  | 'listening'
  | 'processing'
  | 'speaking'
  | 'muted'
  | 'error'
  | 'ended';

export type LiveSaveMode = 'save' | 'temporary';

const LIVE_SAVE_MODE_KEY = 'jexa_live_save_mode';
const MAX_RECONNECT_ATTEMPTS = 2;

export interface LiveVoiceDebugStats {
  textProvider: string;
  voiceProvider: string;
  liveModel: string;
  transport: LiveTransportMode;
  sessionStatus: LiveVoiceStatus;
  inputAudioStatus: 'active' | 'silent' | 'muted' | 'disconnected';
  outputAudioStatus: 'idle' | 'playing' | 'interrupted';
  verifiedTokens: number;
  approximateTokens: number;
  connectionLatencyMs: number;
  reconnectCount: number;
  saveMode: LiveSaveMode;
  lastError: string | null;
}

interface UseLiveVoiceOptions {
  conversationId?: string | null;
  onVoiceReplyReceived?: (text: string) => void;
  onUserSpoke?: (text: string) => void;
  onConversationCreated?: (conversationId: string) => void;
}

function loadSavedLiveSaveMode(): LiveSaveMode {
  return safeStorage.getItem(LIVE_SAVE_MODE_KEY) === 'temporary' ? 'temporary' : 'save';
}

function formatLivePermissionError(err: any): string {
  const name = err?.name || '';
  const msg = String(err?.message || '');

  if (typeof window !== 'undefined' && window.isSecureContext === false && !isNative()) {
    return 'Microphone requires a secure HTTPS (or localhost) connection.';
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return isNative()
      ? 'Microphone permission denied. Enable Microphone access for JEXA in Android App Settings.'
      : 'Microphone access was denied. Please allow microphone permission in browser settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was detected on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is currently in use by another app or call.';
  }
  return msg || 'Failed to start Gemini Live session.';
}

export function useLiveVoice({
  conversationId,
  onVoiceReplyReceived,
  onUserSpoke,
  onConversationCreated,
}: UseLiveVoiceOptions = {}) {
  const [isOpen, setIsOpen] = useState(false);
  const [status, setStatus] = useState<LiveVoiceStatus>('idle');
  const [volume, setVolume] = useState<number>(0);
  const [frequencyData, setFrequencyData] = useState<Uint8Array | null>(null);
  const [aiSpeakingPower, setAiSpeakingPower] = useState<number>(0);
  const [liveTranscript, setLiveTranscript] = useState<string>('');
  const [lastAiResponse, setLastAiResponse] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [saveMode, setSaveModeState] = useState<LiveSaveMode>(loadSavedLiveSaveMode);

  const [debugStats, setDebugStats] = useState<LiveVoiceDebugStats>(() => ({
    textProvider: 'gemini',
    voiceProvider: 'gemini',
    liveModel: getModelSelection().liveVoiceModel || '',
    transport: 'direct_gemini',
    sessionStatus: 'idle',
    inputAudioStatus: 'disconnected',
    outputAudioStatus: 'idle',
    verifiedTokens: 0,
    approximateTokens: 0,
    connectionLatencyMs: 0,
    reconnectCount: 0,
    saveMode: loadSavedLiveSaveMode(),
    lastError: null,
  }));

  // Web Audio & Live Session Refs
  const liveClientRef = useRef<GeminiLiveClient | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const idleSessionTimerRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Playback queue refs
  const activeOutputSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextOutputTimeRef = useRef<number>(0);

  // Turn transcript & persistence buffers
  const userTurnBufferRef = useRef<string>('');
  const aiTurnBufferRef = useRef<string>('');
  const userTurnSavedRef = useRef<boolean>(false);
  const activeConversationIdRef = useRef<string | null | undefined>(conversationId);
  const lastUsageRef = useRef<LiveUsageSnapshot | undefined>(undefined);

  const isStartingRef = useRef(false);
  const userEndedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const consecutiveBargeInFramesRef = useRef(0);
  const statusRef = useRef<LiveVoiceStatus>('idle');
  const isMutedRef = useRef(false);
  const saveModeRef = useRef<LiveSaveMode>(saveMode);

  useEffect(() => {
    activeConversationIdRef.current = conversationId;
  }, [conversationId]);

  useEffect(() => {
    void localChatDb.getSetting<string>(LIVE_SAVE_MODE_KEY).then((stored) => {
      if (stored === 'temporary' || stored === 'save') {
        safeStorage.setItem(LIVE_SAVE_MODE_KEY, stored);
        saveModeRef.current = stored;
        setSaveModeState(stored);
      }
    });
  }, []);

  useEffect(() => {
    saveModeRef.current = saveMode;
    setDebugStats((prev) => ({ ...prev, saveMode }));
  }, [saveMode]);

  useEffect(() => {
    return subscribeModelSelection((sel) => {
      setDebugStats((prev) => ({
        ...prev,
        liveModel: sel.liveVoiceModel || '',
      }));
    });
  }, []);

  const setSaveMode = useCallback((mode: LiveSaveMode) => {
    safeStorage.setItem(LIVE_SAVE_MODE_KEY, mode);
    void localChatDb.setSetting(LIVE_SAVE_MODE_KEY, mode);
    saveModeRef.current = mode;
    setSaveModeState(mode);
  }, []);

  useEffect(() => {
    statusRef.current = status;
    setDebugStats((prev) => ({
      ...prev,
      sessionStatus: status,
      outputAudioStatus:
        status === 'speaking'
          ? 'playing'
          : prev.outputAudioStatus === 'interrupted' && status === 'listening'
          ? 'interrupted'
          : 'idle',
    }));
  }, [status]);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  const stopOutputPlayback = useCallback((markInterrupted = true) => {
    for (const src of activeOutputSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // ignore stopped source errors
      }
    }
    activeOutputSourcesRef.current.clear();

    if (outputAudioCtxRef.current) {
      nextOutputTimeRef.current = outputAudioCtxRef.current.currentTime;
    } else {
      nextOutputTimeRef.current = 0;
    }

    setAiSpeakingPower(0);
    if (markInterrupted) {
      setDebugStats((prev) => ({
        ...prev,
        outputAudioStatus: 'interrupted',
      }));
    }
  }, []);

  const persistUserTurnIfNeeded = useCallback(async () => {
    const cleanUser = userTurnBufferRef.current.trim();
    if (!cleanUser || userTurnSavedRef.current || saveModeRef.current !== 'save') {
      return;
    }
    userTurnSavedRef.current = true;

    try {
      let targetConvId = activeConversationIdRef.current || null;
      if (!targetConvId) {
        const created = await localChatDb.createConversation(cleanUser.slice(0, 40));
        targetConvId = created.id;
        activeConversationIdRef.current = targetConvId;
        onConversationCreated?.(targetConvId);
      }

      await localChatDb.addMessage(targetConvId, {
        role: 'user',
        content: cleanUser,
        status: 'complete',
        metadata: {
          liveVoice: true,
        } as any,
      });

      onUserSpoke?.(cleanUser);
    } catch (err) {
      console.warn('[useLiveVoice] Failed to persist user spoken turn:', err);
    }
  }, [onConversationCreated, onUserSpoke]);

  const persistAssistantTurnIfNeeded = useCallback(
    async (usage?: LiveUsageSnapshot) => {
      const cleanAi = aiTurnBufferRef.current.trim();
      if (!cleanAi) return;

      await persistUserTurnIfNeeded();

      if (saveModeRef.current !== 'save') {
        return;
      }

      try {
        let targetConvId = activeConversationIdRef.current || null;
        if (!targetConvId) {
          const created = await localChatDb.createConversation('Live Voice Conversation');
          targetConvId = created.id;
          activeConversationIdRef.current = targetConvId;
          onConversationCreated?.(targetConvId);
        }

        const effectiveUsage = usage || lastUsageRef.current;
        const activeLiveModel =
          liveClientRef.current?.getActiveModel() || getModelSelection().liveVoiceModel || '';
        await localChatDb.addMessage(targetConvId, {
          role: 'assistant',
          content: cleanAi,
          status: 'complete',
          metadata: {
            provider: 'gemini',
            model: activeLiveModel,
            liveVoice: true,
            inputTokens: effectiveUsage?.promptTokenCount,
            outputTokens: effectiveUsage?.candidatesTokenCount,
            totalTokens: effectiveUsage?.totalTokenCount,
          } as any,
        });

        onVoiceReplyReceived?.(cleanAi);
      } catch (err) {
        console.warn('[useLiveVoice] Failed to persist assistant Live reply:', err);
      }
    },
    [onConversationCreated, onVoiceReplyReceived, persistUserTurnIfNeeded]
  );

  const enqueueOutputPcmChunk = useCallback(
    (base64Pcm: string) => {
      const int16 = base64ToInt16Pcm(base64Pcm);
      if (int16.length === 0) return;

      let outCtx = outputAudioCtxRef.current;
      if (!outCtx || outCtx.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        try {
          outCtx = new AudioCtx({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
        } catch {
          outCtx = new AudioCtx();
        }
        outputAudioCtxRef.current = outCtx;
      }

      if (outCtx.state === 'suspended') {
        void outCtx.resume().catch(() => {});
      }

      const float32 = int16ToFloat32(int16);
      const buffer = outCtx.createBuffer(1, float32.length, LIVE_OUTPUT_SAMPLE_RATE);
      buffer.getChannelData(0).set(float32);

      const source = outCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(outCtx.destination);

      const now = outCtx.currentTime;
      const startTime = Math.max(now + 0.015, nextOutputTimeRef.current || now + 0.015);
      nextOutputTimeRef.current = startTime + buffer.duration;

      activeOutputSourcesRef.current.add(source);
      setStatus('speaking');
      setAiSpeakingPower(Math.min(1, Math.max(0.35, computeRms(float32) * 3.5)));

      source.onended = () => {
        activeOutputSourcesRef.current.delete(source);
        source.disconnect();
        if (activeOutputSourcesRef.current.size === 0 && statusRef.current === 'speaking') {
          setAiSpeakingPower(0);
          setStatus(isMutedRef.current ? 'muted' : 'listening');
        }
      };

      try {
        source.start(startTime);
      } catch {
        activeOutputSourcesRef.current.delete(source);
      }
    },
    []
  );

  const cleanupResources = useCallback(() => {
    isStartingRef.current = false;

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (idleSessionTimerRef.current) {
      clearTimeout(idleSessionTimerRef.current);
      idleSessionTimerRef.current = null;
    }

    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }

    if (liveClientRef.current) {
      try {
        liveClientRef.current.close();
      } catch {
        // ignore
      }
      liveClientRef.current = null;
    }

    stopOutputPlayback(false);

    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      workletNodeRef.current = null;
    }

    if (processorRef.current) {
      try {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }

    if (mediaStreamRef.current) {
      try {
        mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      } catch {
        // ignore
      }
      mediaStreamRef.current = null;
    }

    if (inputAudioCtxRef.current && inputAudioCtxRef.current.state !== 'closed') {
      try {
        void inputAudioCtxRef.current.close().catch(() => {});
      } catch {
        // ignore
      }
      inputAudioCtxRef.current = null;
    }

    if (outputAudioCtxRef.current && outputAudioCtxRef.current.state !== 'closed') {
      try {
        void outputAudioCtxRef.current.close().catch(() => {});
      } catch {
        // ignore
      }
      outputAudioCtxRef.current = null;
    }

    analyserRef.current = null;
    setVolume(0);
    setFrequencyData(null);
    setAiSpeakingPower(0);
    setDebugStats((prev) => ({
      ...prev,
      inputAudioStatus: 'disconnected',
      outputAudioStatus: 'idle',
    }));
  }, [stopOutputPlayback]);

  const resetIdleTimer = useCallback(() => {
    if (idleSessionTimerRef.current) {
      clearTimeout(idleSessionTimerRef.current);
    }
    idleSessionTimerRef.current = setTimeout(() => {
      if (statusRef.current === 'listening' || statusRef.current === 'idle') {
        userEndedRef.current = true;
        cleanupResources();
        setStatus('ended');
        setIsOpen(false);
      }
    }, 120000);
  }, [cleanupResources]);

  const interruptAiSpeech = useCallback(() => {
    stopOutputPlayback(true);
    liveClientRef.current?.sendInterrupt();
    if (statusRef.current === 'speaking') {
      setStatus(isMutedRef.current ? 'muted' : 'listening');
    }
  }, [stopOutputPlayback]);

  const startLiveSessionInternal = useCallback(
    async (isReconnect = false) => {
      if (isStartingRef.current) return;

      const modelSelection = getModelSelection();
      const liveCheck = validateModelForRole(modelSelection.liveVoiceModel, 'live');
      if (!liveCheck.valid) {
        showToast(
          liveCheck.error || 'Choose a Gemini Live model in Settings > Voice & Speech first.',
          'error'
        );
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('jexa:open-settings', { detail: { section: 'voice-speech' } }));
        }
        return;
      }

      isStartingRef.current = true;
      userEndedRef.current = false;

      if (!isReconnect) {
        reconnectAttemptRef.current = 0;
        userTurnBufferRef.current = '';
        aiTurnBufferRef.current = '';
        userTurnSavedRef.current = false;
        lastUsageRef.current = undefined;
        setLiveTranscript('');
        setLastAiResponse('');
        setIsMuted(false);
        isMutedRef.current = false;
      }

      cleanupResources();
      setIsOpen(true);
      setStatus(isReconnect ? 'reconnecting' : 'connecting');
      setErrorMessage(null);

      try {
        // 1. Acquire microphone with hardware EC + NS + AGC
        if (!navigator?.mediaDevices?.getUserMedia) {
          throw new Error(
            window.isSecureContext === false
              ? 'Microphone access requires HTTPS.'
              : 'Audio capture is not supported in this browser or WebView.'
          );
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        });
        mediaStreamRef.current = stream;

        // 2. Setup 16kHz AudioContext (resamples gracefully if hardware locks at 44.1kHz/48kHz)
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        let inCtx: AudioContext;
        try {
          inCtx = new AudioCtx({ sampleRate: LIVE_INPUT_SAMPLE_RATE });
        } catch {
          inCtx = new AudioCtx();
        }
        inputAudioCtxRef.current = inCtx;
        if (inCtx.state === 'suspended') {
          await inCtx.resume();
        }

        const analyser = inCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        analyserRef.current = analyser;

        const source = inCtx.createMediaStreamSource(stream);
        source.connect(analyser);

        // 3. Load compact recent conversation context (without duplicating 8-msg cutoff)
        const targetConvId = activeConversationIdRef.current;
        const localHistory = targetConvId
          ? (await localChatDb.getMessages(targetConvId))
              .filter((m) => m.status !== 'error' && (m.role === 'user' || m.role === 'assistant'))
              .slice(-16)
              .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
          : [];

        // 4. Open persistent Gemini Live session (backend WS bridge or direct on-device WS)
        const client = new GeminiLiveClient({
          onConnecting: ({ model, transport }) => {
            setDebugStats((prev) => ({
              ...prev,
              liveModel: model,
              transport,
              lastError: null,
            }));
          },
          onReady: ({ model, transport, latencyMs }) => {
            setStatus(isMutedRef.current ? 'muted' : 'listening');
            setDebugStats((prev) => ({
              ...prev,
              liveModel: model,
              transport,
              connectionLatencyMs: latencyMs,
              reconnectCount: reconnectAttemptRef.current,
              lastError: null,
            }));
            resetIdleTimer();
          },
          onAudioChunk: (base64Pcm) => {
            resetIdleTimer();
            enqueueOutputPcmChunk(base64Pcm);
          },
          onInputTranscription: (text, finished) => {
            resetIdleTimer();
            const clean = text.trim();
            if (!clean) return;

            userTurnBufferRef.current = finished
              ? clean
              : userTurnBufferRef.current
              ? `${userTurnBufferRef.current} ${clean}`.replace(/\s+/g, ' ').trim()
              : clean;
            // Avoid stuttered repeats if Gemini emits cumulative text
            if (clean.length > userTurnBufferRef.current.length * 0.8 && clean.startsWith(userTurnBufferRef.current.slice(0, 8))) {
              userTurnBufferRef.current = clean;
            }
            setLiveTranscript(userTurnBufferRef.current);

            if (finished) {
              void persistUserTurnIfNeeded();
            }
          },
          onOutputTranscription: (text, finished) => {
            resetIdleTimer();
            const clean = text.trim();
            if (!clean) return;

            aiTurnBufferRef.current =
              finished && clean.length >= aiTurnBufferRef.current.length
                ? clean
                : aiTurnBufferRef.current
                ? `${aiTurnBufferRef.current} ${clean}`.replace(/\s+/g, ' ').trim()
                : clean;
            setLastAiResponse(aiTurnBufferRef.current);
          },
          onInterrupted: () => {
            stopOutputPlayback(true);
            if (statusRef.current === 'speaking') {
              setStatus(isMutedRef.current ? 'muted' : 'listening');
            }
          },
          onUsage: (usage) => {
            lastUsageRef.current = usage;
            const total =
              usage.totalTokenCount ??
              (usage.promptTokenCount ?? 0) + (usage.candidatesTokenCount ?? 0);
            if (total > 0) {
              setDebugStats((prev) => ({
                ...prev,
                verifiedTokens: prev.verifiedTokens + total,
              }));
            }
          },
          onTurnComplete: (usage) => {
            resetIdleTimer();
            const finalAi = aiTurnBufferRef.current.trim();
            const finalUser = userTurnBufferRef.current.trim();
            if (!usage && (finalAi || finalUser)) {
              const approx = Math.ceil((finalAi.length + finalUser.length) / 4);
              setDebugStats((prev) => ({
                ...prev,
                approximateTokens: prev.approximateTokens + approx,
              }));
            }

            void persistAssistantTurnIfNeeded(usage).finally(() => {
              userTurnBufferRef.current = '';
              aiTurnBufferRef.current = '';
              userTurnSavedRef.current = false;
            });

            if (activeOutputSourcesRef.current.size === 0) {
              setStatus(isMutedRef.current ? 'muted' : 'listening');
            }
          },
          onGoAway: () => {
            if (!userEndedRef.current && reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS) {
              reconnectAttemptRef.current += 1;
              setStatus('reconnecting');
              reconnectTimerRef.current = setTimeout(() => {
                void startLiveSessionInternal(true);
              }, 700);
            }
          },
          onError: (err) => {
            setErrorMessage(err.message);
            setDebugStats((prev) => ({
              ...prev,
              lastError: err.message,
            }));

            if (err.recoverable && !userEndedRef.current && reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS) {
              reconnectAttemptRef.current += 1;
              setStatus('reconnecting');
              reconnectTimerRef.current = setTimeout(() => {
                void startLiveSessionInternal(true);
              }, 900 * reconnectAttemptRef.current);
              return;
            }

            stopOutputPlayback(false);
            setStatus('error');
          },
          onClose: (detail) => {
            if (
              detail?.unexpected &&
              !userEndedRef.current &&
              statusRef.current !== 'error' &&
              reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS
            ) {
              reconnectAttemptRef.current += 1;
              setStatus('reconnecting');
              reconnectTimerRef.current = setTimeout(() => {
                void startLiveSessionInternal(true);
              }, 900 * reconnectAttemptRef.current);
            }
          },
        });

        liveClientRef.current = client;

        await client.connect({
          conversationId: targetConvId,
          history: localHistory,
          personaId: 'empathetic_companion',
          voiceId: modelSelection.voicePersona || 'aura',
          model: liveCheck.cleaned,
        });

        // 5. Stream PCM16 LE 16kHz audio frames continuously over Live session
        const sendMicSamples = (rawSamples: Float32Array) => {
          if (isMutedRef.current || statusRef.current === 'connecting' || statusRef.current === 'reconnecting') {
            return;
          }
          const rms = computeRms(rawSamples);
          // Barge-in responsiveness + noise gate (send speech above subtle floor)
          if (rms < 0.012 && statusRef.current !== 'speaking') {
            return;
          }
          if (statusRef.current === 'speaking' && rms > 0.16) {
            consecutiveBargeInFramesRef.current += 1;
            if (consecutiveBargeInFramesRef.current >= 3) {
              stopOutputPlayback(true);
              consecutiveBargeInFramesRef.current = 0;
            }
          } else {
            consecutiveBargeInFramesRef.current = 0;
          }

          const resampled =
            inCtx.sampleRate === LIVE_INPUT_SAMPLE_RATE
              ? rawSamples
              : resampleFloat32(rawSamples, inCtx.sampleRate, LIVE_INPUT_SAMPLE_RATE);
          if (resampled.length === 0) return;

          const pcm16 = float32ToInt16Pcm(resampled);
          const base64 = int16ToBase64(pcm16);
          liveClientRef.current?.sendAudioChunk(base64, 'audio/pcm;rate=16000');
        };

        // Silent zero-gain sink prevents loopback feedback on Android WebView / desktop
        const silentGain = inCtx.createGain();
        silentGain.gain.value = 0;
        silentGain.connect(inCtx.destination);

        const processor = inCtx.createScriptProcessor(1024, 1, 1);
        processor.onaudioprocess = (ev) => {
          const channel = ev.inputBuffer.getChannelData(0);
          sendMicSamples(channel);
        };
        source.connect(processor);
        processor.connect(silentGain);
        processorRef.current = processor;

        // 6. Orb Audio Visualizer loop
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        const monitorAudio = () => {
          if (!analyserRef.current) return;
          analyserRef.current.getByteFrequencyData(dataArray);
          setFrequencyData(new Uint8Array(dataArray));

          let sum = 0;
          for (let i = 0; i < bufferLength; i++) {
            sum += dataArray[i];
          }
          const normalized = isMutedRef.current ? 0 : Math.min(1, sum / bufferLength / 110);
          setVolume(normalized);

          const audible = normalized > 0.05;
          setDebugStats((prev) => ({
            ...prev,
            inputAudioStatus: isMutedRef.current ? 'muted' : audible ? 'active' : 'silent',
          }));

          animFrameRef.current = requestAnimationFrame(monitorAudio);
        };
        animFrameRef.current = requestAnimationFrame(monitorAudio);
      } catch (err: any) {
        const friendly = formatLivePermissionError(err);
        setErrorMessage(friendly);
        setStatus('error');
        setDebugStats((prev) => ({
          ...prev,
          lastError: friendly,
        }));
      } finally {
        isStartingRef.current = false;
      }
    },
    [
      cleanupResources,
      enqueueOutputPcmChunk,
      persistAssistantTurnIfNeeded,
      persistUserTurnIfNeeded,
      resetIdleTimer,
      stopOutputPlayback,
    ]
  );

  const startLiveMode = useCallback(() => {
    return startLiveSessionInternal(false);
  }, [startLiveSessionInternal]);

  const closeLiveMode = useCallback(() => {
    userEndedRef.current = true;
    cleanupResources();
    setStatus('ended');
    setIsOpen(false);
  }, [cleanupResources]);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      isMutedRef.current = next;
      if (next) {
        liveClientRef.current?.sendAudioStreamEnd();
        if (statusRef.current === 'speaking') {
          stopOutputPlayback(true);
        }
        setStatus('muted');
      } else if (statusRef.current === 'muted') {
        setStatus('listening');
      }
      return next;
    });
  }, [stopOutputPlayback]);

  useEffect(() => {
    return () => {
      userEndedRef.current = true;
      cleanupResources();
    };
  }, [cleanupResources]);

  return {
    isOpen,
    status,
    volume,
    frequencyData,
    aiSpeakingPower,
    liveTranscript,
    lastAiResponse,
    errorMessage,
    isMuted,
    saveMode,
    setSaveMode,
    debugStats,
    startLiveMode,
    closeLiveMode,
    toggleMute,
    interruptAiSpeech,
    retry: () => startLiveSessionInternal(false),
    retryConnection: () => startLiveSessionInternal(false),
  };
}
