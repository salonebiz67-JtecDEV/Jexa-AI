import { useState, useEffect, useCallback } from 'react';
import { initVariablesStorage } from '../services/variablesStorage';
import { LocalGeminiService } from '../services/localGemini.service';
import { localChatDb } from '../services/localChatDb';
import { BrainProfile, ProviderStatus, PersonalityStyle } from '../../shared/types';
import { PERSONALITY_PRESETS } from '../../ai/brain/personality';
import {
  AuthoritativeModelSelection,
  getModelSelection,
  resetModelSelection,
  saveModelSelection,
  subscribeModelSelection,
} from '../../shared/config/model-selection';

export function useBrainSettings() {
  const [profile, setProfile] = useState<BrainProfile | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [modelSelection, setModelSelection] = useState<AuthoritativeModelSelection>(() =>
    getModelSelection()
  );
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    setModelSelection(getModelSelection());
    return subscribeModelSelection(setModelSelection);
  }, []);

  const fetchProfile = useCallback(async () => {
    try {
      setIsLoading(true);
      await initVariablesStorage();
      const localData = LocalGeminiService.getLocalBrainProfile();
      const storedProfile = await localChatDb.getBrainProfile(localData.profile.id);
      const sel = getModelSelection();

      const mergedProfile: BrainProfile = {
        ...localData.profile,
        ...(storedProfile || {}),
        id: localData.profile.id,
        selectedTextProvider: 'gemini',
        selectedTextModel: sel.primaryChatModel,
        selectedBackupModel: sel.backupChatModel,
        backupEnabled: sel.backupEnabled,
        selectedVoiceProvider: 'gemini',
        selectedVoiceModel: sel.voiceTtsModel,
        selectedLiveModel: sel.liveVoiceModel,
        modelSelectionUpdatedAt: sel.updatedAt,
        voiceSettings: {
          ...localData.profile.voiceSettings,
          ...(storedProfile?.voiceSettings || {}),
          voiceId: sel.voicePersona,
        },
      };

      setModelSelection(sel);
      setProfile(mergedProfile);
      setProviderStatus(localData.providerStatus);
    } catch (err) {
      console.error('[useBrainSettings] Fetch error:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchProfile();
  }, [fetchProfile]);

  const persistProfileUpdates = useCallback(
    async (updates: Partial<BrainProfile>): Promise<BrainProfile | null> => {
      const base = profile || LocalGeminiService.getLocalBrainProfile().profile;
      const next: BrainProfile = {
        ...base,
        ...updates,
        toneParameters: updates.toneParameters
          ? { ...base.toneParameters, ...updates.toneParameters }
          : base.toneParameters,
        voiceSettings: updates.voiceSettings
          ? { ...base.voiceSettings, ...updates.voiceSettings }
          : base.voiceSettings,
      };
      setProfile(next);
      await localChatDb.saveBrainProfile(next);
      return next;
    },
    [profile]
  );

  const updatePersona = useCallback(
    async (personality: PersonalityStyle) => {
      try {
        await persistProfileUpdates({ activePersonality: personality });
      } catch (err) {
        console.error('[useBrainSettings] Update persona error:', err);
      }
    },
    [persistProfileUpdates]
  );

  const updateSettings = useCallback(
    async (updates: Partial<BrainProfile>) => {
      try {
        await persistProfileUpdates(updates);
      } catch (err) {
        console.error('[useBrainSettings] Update settings error:', err);
      }
    },
    [persistProfileUpdates]
  );

  const updateModelSelection = useCallback(
    (updates: Partial<Omit<AuthoritativeModelSelection, 'updatedAt'>>) => {
      const next = saveModelSelection(updates);
      setModelSelection(next);
      return next;
    },
    []
  );

  const clearModelSelection = useCallback(() => {
    const empty = resetModelSelection();
    setModelSelection(empty);
    return empty;
  }, []);

  return {
    profile,
    providerStatus,
    modelSelection,
    isLoading,
    updatePersona,
    updateSettings,
    updateModelSelection,
    clearModelSelection,
    refresh: fetchProfile,
    presets: PERSONALITY_PRESETS,
  };
}
