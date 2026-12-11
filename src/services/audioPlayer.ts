import { safeStorage } from './storage';
import { localChatDb } from './localChatDb';

/**
 * Audio Player Service for JEXA AI Companion
 * Supports single-active message playback with idle, loading, playing, paused, and error states,
 * binary Blob & URL playback, real pause/resume, safe Object URL lifecycle management,
 * and persistent speaker cache hit/miss diagnostics.
 */

export type AudioPlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused';

export interface AudioPlayerSnapshot {
  status: AudioPlaybackStatus;
  activeMessageId: string | null;
  error: string | null;
  errorMessageId: string | null;
  activeAudioCached: boolean | null;
  activeAudioModel: string | null;
  lastPlaybackMessageId: string | null;
  lastPlaybackCached: boolean | null;
  lastPlaybackModel: string | null;
  cacheHits: number;
  cacheMisses: number;
  ttsSynthesisRequests: number;
}

const AUDIO_CACHE_TELEMETRY_KEY = 'jexa_audio_cache_telemetry_v1';

interface PersistedAudioCacheTelemetry {
  cacheHits: number;
  cacheMisses: number;
  ttsSynthesisRequests: number;
  lastPlaybackMessageId: string | null;
  lastPlaybackCached: boolean | null;
  lastPlaybackModel: string | null;
}

function loadTelemetry(): PersistedAudioCacheTelemetry {
  try {
    const raw = safeStorage.getItem(AUDIO_CACHE_TELEMETRY_KEY);
    if (!raw) {
      return {
        cacheHits: 0,
        cacheMisses: 0,
        ttsSynthesisRequests: 0,
        lastPlaybackMessageId: null,
        lastPlaybackCached: null,
        lastPlaybackModel: null,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      cacheHits: typeof parsed?.cacheHits === 'number' ? parsed.cacheHits : 0,
      cacheMisses: typeof parsed?.cacheMisses === 'number' ? parsed.cacheMisses : 0,
      ttsSynthesisRequests:
        typeof parsed?.ttsSynthesisRequests === 'number' ? parsed.ttsSynthesisRequests : 0,
      lastPlaybackMessageId:
        typeof parsed?.lastPlaybackMessageId === 'string' ? parsed.lastPlaybackMessageId : null,
      lastPlaybackCached:
        typeof parsed?.lastPlaybackCached === 'boolean' ? parsed.lastPlaybackCached : null,
      lastPlaybackModel:
        typeof parsed?.lastPlaybackModel === 'string' ? parsed.lastPlaybackModel : null,
    };
  } catch {
    return {
      cacheHits: 0,
      cacheMisses: 0,
      ttsSynthesisRequests: 0,
      lastPlaybackMessageId: null,
      lastPlaybackCached: null,
      lastPlaybackModel: null,
    };
  }
}

type AudioStateListener = (snapshot: AudioPlayerSnapshot) => void;

class AudioPlayerService {
  private currentAudio: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;
  private _status: AudioPlaybackStatus = 'idle';
  private _activeMessageId: string | null = null;
  private _error: string | null = null;
  private _errorMessageId: string | null = null;
  private _activeAudioCached: boolean | null = null;
  private _activeAudioModel: string | null = null;
  private _telemetry: PersistedAudioCacheTelemetry = loadTelemetry();
  private listeners = new Set<AudioStateListener>();

  public get isPlaying(): boolean {
    return this._status === 'playing';
  }

  private persistTelemetry(): void {
    try {
      safeStorage.setItem(AUDIO_CACHE_TELEMETRY_KEY, JSON.stringify(this._telemetry));
    } catch {
      // ignore storage errors
    }
    void localChatDb.setSetting(AUDIO_CACHE_TELEMETRY_KEY, this._telemetry).catch(() => {
      // ignore IndexedDB errors
    });
  }

  public hydrateTelemetry(stored?: Partial<PersistedAudioCacheTelemetry> | null): void {
    if (!stored || typeof stored !== 'object') return;
    this._telemetry = {
      cacheHits:
        typeof stored.cacheHits === 'number'
          ? Math.max(this._telemetry.cacheHits, stored.cacheHits)
          : this._telemetry.cacheHits,
      cacheMisses:
        typeof stored.cacheMisses === 'number'
          ? Math.max(this._telemetry.cacheMisses, stored.cacheMisses)
          : this._telemetry.cacheMisses,
      ttsSynthesisRequests:
        typeof stored.ttsSynthesisRequests === 'number'
          ? Math.max(this._telemetry.ttsSynthesisRequests, stored.ttsSynthesisRequests)
          : this._telemetry.ttsSynthesisRequests,
      lastPlaybackMessageId:
        typeof stored.lastPlaybackMessageId === 'string'
          ? stored.lastPlaybackMessageId
          : this._telemetry.lastPlaybackMessageId,
      lastPlaybackCached:
        typeof stored.lastPlaybackCached === 'boolean'
          ? stored.lastPlaybackCached
          : this._telemetry.lastPlaybackCached,
      lastPlaybackModel:
        typeof stored.lastPlaybackModel === 'string'
          ? stored.lastPlaybackModel
          : this._telemetry.lastPlaybackModel,
    };
    this.notify();
  }

  public getSnapshot(): AudioPlayerSnapshot {
    return {
      status: this._status,
      activeMessageId: this._activeMessageId,
      error: this._error,
      errorMessageId: this._errorMessageId,
      activeAudioCached: this._activeAudioCached,
      activeAudioModel: this._activeAudioModel,
      lastPlaybackMessageId: this._telemetry.lastPlaybackMessageId,
      lastPlaybackCached: this._telemetry.lastPlaybackCached,
      lastPlaybackModel: this._telemetry.lastPlaybackModel,
      cacheHits: this._telemetry.cacheHits,
      cacheMisses: this._telemetry.cacheMisses,
      ttsSynthesisRequests: this._telemetry.ttsSynthesisRequests,
    };
  }

  public subscribe(listener: AudioStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  public recordCacheHit(): void {
    this._telemetry.cacheHits += 1;
    this.persistTelemetry();
    this.notify();
  }

  public recordCacheMiss(): void {
    this._telemetry.cacheMisses += 1;
    this.persistTelemetry();
    this.notify();
  }

  public recordSynthesisRequest(): void {
    this._telemetry.ttsSynthesisRequests += 1;
    this.persistTelemetry();
    this.notify();
  }

  public resetCacheTelemetry(): void {
    this._telemetry = {
      cacheHits: 0,
      cacheMisses: 0,
      ttsSynthesisRequests: 0,
      lastPlaybackMessageId: null,
      lastPlaybackCached: null,
      lastPlaybackModel: null,
    };
    try {
      safeStorage.removeItem(AUDIO_CACHE_TELEMETRY_KEY);
    } catch {
      // ignore
    }
    void localChatDb.removeSetting(AUDIO_CACHE_TELEMETRY_KEY).catch(() => {
      // ignore
    });
    this.notify();
  }

  private cleanupMediaElement(): void {
    if (this.currentAudio) {
      try {
        this.currentAudio.onended = null;
        this.currentAudio.onerror = null;
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
        this.currentAudio.src = '';
      } catch {
        // ignore abort
      }
      this.currentAudio = null;
    }

    if (this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(this.currentObjectUrl);
      } catch {
        // ignore
      }
      this.currentObjectUrl = null;
    }
  }

  /**
   * Marks a message as loading voice audio and stops any previously playing message.
   */
  public setLoading(messageId: string): void {
    this.cleanupMediaElement();
    this._status = 'loading';
    this._activeMessageId = messageId;
    this._error = null;
    this._errorMessageId = null;
    this._activeAudioCached = false;
    this._activeAudioModel = null;
    this.notify();
  }

  /**
   * Records a voice failure for a specific message without masking the real reason.
   */
  public setError(messageId: string, errorMessage: string): void {
    this.cleanupMediaElement();
    this._status = 'idle';
    this._activeMessageId = null;
    this._error = errorMessage || 'Voice synthesis failed.';
    this._errorMessageId = messageId;
    this._activeAudioCached = null;
    this._activeAudioModel = null;
    this.notify();
  }

  public clearError(messageId?: string): void {
    if (!messageId || this._errorMessageId === messageId) {
      this._error = null;
      this._errorMessageId = null;
      this.notify();
    }
  }

  /**
   * Immediately stops any active audio and resets playback state.
   */
  public stop(): void {
    this.cleanupMediaElement();
    this._status = 'idle';
    this._activeMessageId = null;
    this._activeAudioCached = null;
    this._activeAudioModel = null;
    this.notify();
  }

  /**
   * Pauses the currently playing message audio while retaining position and Object URL.
   */
  public pause(): void {
    if (this.currentAudio && this._status === 'playing') {
      try {
        this.currentAudio.pause();
        this._status = 'paused';
        this.notify();
      } catch {
        this.stop();
      }
    }
  }

  /**
   * Resumes paused audio for the active message without re-fetching.
   */
  public async resume(): Promise<void> {
    if (!this.currentAudio || this._status !== 'paused') return;
    try {
      this._status = 'playing';
      this.notify();
      await this.currentAudio.play();
    } catch (err: any) {
      const msg =
        err?.name === 'NotAllowedError'
          ? 'Audio playback requires user interaction.'
          : err?.message || 'Audio could not resume on this device.';
      const targetId = this._activeMessageId;
      if (targetId) {
        this.setError(targetId, msg);
      } else {
        this.stop();
      }
      throw new Error(msg);
    }
  }

  /**
   * Plays a binary audio Blob for an optional messageId. Only one message plays at a time.
   */
  public async playBlob(
    blob: Blob,
    messageId?: string,
    meta?: { cached?: boolean; model?: string }
  ): Promise<void> {
    this.cleanupMediaElement();

    if (!blob || blob.size === 0) {
      const err = new Error('No audio data received from voice provider.');
      if (messageId) this.setError(messageId, err.message);
      throw err;
    }

    const objectUrl = URL.createObjectURL(blob);
    this.currentObjectUrl = objectUrl;
    this._activeMessageId = messageId || null;
    this._error = null;
    this._errorMessageId = null;
    this._activeAudioCached = typeof meta?.cached === 'boolean' ? meta.cached : null;
    this._activeAudioModel = meta?.model || null;

    if (messageId) {
      this._telemetry.lastPlaybackMessageId = messageId;
      this._telemetry.lastPlaybackCached = this._activeAudioCached;
      this._telemetry.lastPlaybackModel = this._activeAudioModel;
      this.persistTelemetry();
    }

    return this.playMediaUrl(objectUrl, messageId);
  }

  /**
   * Plays an audio URL (e.g. data:audio/... or object URL) for an optional messageId.
   */
  public async playUrl(
    url: string,
    messageId?: string,
    meta?: { cached?: boolean; model?: string }
  ): Promise<void> {
    this.cleanupMediaElement();

    if (!url || typeof url !== 'string') {
      const err = new Error('Invalid audio URL provided.');
      if (messageId) this.setError(messageId, err.message);
      throw err;
    }

    this._activeMessageId = messageId || null;
    this._error = null;
    this._errorMessageId = null;
    this._activeAudioCached = typeof meta?.cached === 'boolean' ? meta.cached : null;
    this._activeAudioModel = meta?.model || null;

    if (messageId) {
      this._telemetry.lastPlaybackMessageId = messageId;
      this._telemetry.lastPlaybackCached = this._activeAudioCached;
      this._telemetry.lastPlaybackModel = this._activeAudioModel;
      this.persistTelemetry();
    }

    return this.playMediaUrl(url, messageId);
  }

  private playMediaUrl(url: string, messageId?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const audio = new Audio();
      this.currentAudio = audio;
      this._status = 'playing';
      this.notify();

      audio.onended = () => {
        if (this.currentAudio === audio) {
          this.cleanupMediaElement();
          this._status = 'idle';
          this._activeMessageId = null;
          this._activeAudioCached = null;
          this._activeAudioModel = null;
          this.notify();
        }
        resolve();
      };

      audio.onerror = () => {
        const msg = 'Audio was generated, but the device could not play it.';
        if (this.currentAudio === audio) {
          this.cleanupMediaElement();
          this._status = 'idle';
          this._activeMessageId = null;
          this._activeAudioCached = null;
          this._activeAudioModel = null;
          if (messageId) {
            this._error = msg;
            this._errorMessageId = messageId;
          }
          this.notify();
        }
        reject(new Error(msg));
      };

      audio.src = url;
      audio.load();

      const playPromise = audio.play();
      if (playPromise !== undefined) {
        playPromise.catch((err) => {
          const msg =
            err?.name === 'NotAllowedError'
              ? 'Audio playback requires user interaction.'
              : 'Audio was generated, but the device could not play it.';
          if (this.currentAudio === audio) {
            this.cleanupMediaElement();
            this._status = 'idle';
            this._activeMessageId = null;
            this._activeAudioCached = null;
            this._activeAudioModel = null;
            if (messageId) {
              this._error = msg;
              this._errorMessageId = messageId;
            }
            this.notify();
          }
          reject(new Error(msg));
        });
      }
    });
  }
}

export const AudioPlayer = new AudioPlayerService();
