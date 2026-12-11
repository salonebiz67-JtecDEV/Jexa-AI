import { localChatDb } from './localChatDb';
import { LocalUsageTracker, LocalUsageEntry } from './localUsageTracker';
import { AudioPlayer } from './audioPlayer';
import { LocalErrorLog } from './localErrorLog';
import { safeStorage } from './storage';
import {
  AuthoritativeModelSelection,
  MODEL_SELECTION_STORAGE_KEY,
  getModelSelection,
  hasExplicitModelSelection,
  hydrateModelSelection,
  subscribeModelSelection,
} from '../../shared/config/model-selection';

let bootstrapPromise: Promise<void> | null = null;
let modelSubInitialized = false;

/**
 * Opens IndexedDB v3, runs safe one-time migration from legacy localStorage keys
 * into IndexedDB stores, and hydrates runtime caches before React mounts.
 */
export function initLocalDatabase(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    try {
      await localChatDb.ensureReady();

      // 1. Model selection (settings_kv)
      const dbModelSel = await localChatDb.getSetting<Partial<AuthoritativeModelSelection>>(
        'model_selection_v1'
      );
      if (dbModelSel && (dbModelSel.updatedAt || dbModelSel.primaryChatModel || dbModelSel.voiceTtsModel || dbModelSel.liveVoiceModel)) {
        hydrateModelSelection(dbModelSel);
      } else if (hasExplicitModelSelection()) {
        await localChatDb.setSetting('model_selection_v1', getModelSelection());
      } else {
        const legacyRaw = safeStorage.getItem(MODEL_SELECTION_STORAGE_KEY);
        if (legacyRaw) {
          try {
            const parsed = JSON.parse(legacyRaw);
            const hydrated = hydrateModelSelection(parsed);
            await localChatDb.setSetting('model_selection_v1', hydrated);
          } catch {
            // ignore malformed legacy envelope
          }
        }
      }

      if (!modelSubInitialized) {
        modelSubInitialized = true;
        subscribeModelSelection((state) => {
          if (
            state.updatedAt === null &&
            !state.primaryChatModel &&
            !state.backupChatModel &&
            !state.voiceTtsModel &&
            !state.liveVoiceModel
          ) {
            void localChatDb.removeSetting('model_selection_v1').catch(() => {});
          } else {
            void localChatDb.setSetting('model_selection_v1', state).catch(() => {});
          }
        });
      }

      // 2. Usage logs (usage_logs)
      const dbUsageLogs = await localChatDb.getUsageLogs(500);
      if (dbUsageLogs.length > 0) {
        LocalUsageTracker.hydrateEntries(dbUsageLogs as LocalUsageEntry[]);
      } else {
        const localEntries = LocalUsageTracker.getEntries();
        if (localEntries.length > 0) {
          await localChatDb.replaceUsageLogs(localEntries);
        }
      }

      // 3. Audio cache telemetry (settings_kv)
      const dbAudioTelemetry = await localChatDb.getSetting<any>('jexa_audio_cache_telemetry_v1');
      if (dbAudioTelemetry) {
        AudioPlayer.hydrateTelemetry(dbAudioTelemetry);
      } else {
        const snap = AudioPlayer.getSnapshot();
        if (snap.cacheHits > 0 || snap.cacheMisses > 0 || snap.ttsSynthesisRequests > 0) {
          await localChatDb.setSetting('jexa_audio_cache_telemetry_v1', {
            cacheHits: snap.cacheHits,
            cacheMisses: snap.cacheMisses,
            ttsSynthesisRequests: snap.ttsSynthesisRequests,
            lastPlaybackMessageId: snap.lastPlaybackMessageId,
            lastPlaybackCached: snap.lastPlaybackCached,
            lastPlaybackModel: snap.lastPlaybackModel,
          });
        }
      }

      // 4. Error logs (error_logs)
      const dbErrors = await localChatDb.getErrorLogs(150);
      if (dbErrors.length > 0) {
        LocalErrorLog.hydrate(dbErrors);
      }

      // 5. Migrate per-model limits & schedules & active conversation & live save mode if only in localStorage
      const dbLimits = await localChatDb.getSetting('jexa_per_model_limits_v1');
      if (!dbLimits) {
        const rawLimits = safeStorage.getItem('jexa_per_model_limits_v1');
        if (rawLimits) {
          try {
            await localChatDb.setSetting('jexa_per_model_limits_v1', JSON.parse(rawLimits));
          } catch {
            // ignore
          }
        }
      }

      const dbSchedules = await localChatDb.getWorkspaceItem('schedules');
      if (!dbSchedules) {
        const rawSchedules = safeStorage.getItem('jexa_schedules_v1');
        if (rawSchedules) {
          try {
            const parsed = JSON.parse(rawSchedules);
            if (Array.isArray(parsed)) {
              await localChatDb.setWorkspaceItem('schedules', parsed);
            }
          } catch {
            // ignore
          }
        }
      }

      const dbActiveConv = await localChatDb.getSetting<string>('jexa_active_conv_id');
      if (!dbActiveConv) {
        const legacyActive = safeStorage.getItem('jexa_active_conv_id');
        if (legacyActive) {
          await localChatDb.setSetting('jexa_active_conv_id', legacyActive);
        }
      }

      const dbLiveSave = await localChatDb.getSetting<string>('jexa_live_save_mode');
      if (!dbLiveSave) {
        const legacySave = safeStorage.getItem('jexa_live_save_mode');
        if (legacySave) {
          await localChatDb.setSetting('jexa_live_save_mode', legacySave);
        }
      }
    } catch (err) {
      console.warn('[localDbBootstrap] Database hydration warning:', err);
    }
  })();

  return bootstrapPromise;
}
