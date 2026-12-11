import { useState, useEffect, useCallback } from 'react';
import { ApiClient } from '../services/api.client';
import { initVariablesStorage } from '../services/variablesStorage';
import { BrainProfile, ProviderStatus, PersonalityStyle } from '../../shared/types';
import { PERSONALITY_PRESETS } from '../../ai/brain/personality';
import {
  AuthoritativeModelSelection,
  getModelSelection,
  mergeServerBrainProfileSafely,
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
      const data = await ApiClient.getBrainProfile();
      const reconciled = mergeServerBrainProfileSafely(data.profile, getModelSelection());
      setModelSelection(reconciled);
      setProfile({
        ...data.profile,
        selectedTextModel: reconciled.primaryChatModel,
        selectedBackupModel: reconciled.backupChatModel,
        backupEnabled: reconciled.backupEnabled,
        selectedVoiceModel: reconciled.voiceTtsModel,
        selectedLiveModel: reconciled.liveVoiceModel,
        modelSelectionUpdatedAt: reconciled.updatedAt,
        voiceSettings: {
          ...data.profile.voiceSettings,
          voiceId: reconciled.voicePersona,
        },
      });
      setProviderStatus(data.providerStatus);
    } catch (err) {
      console.error('[useBrainSettings] Fetch error:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchProfile();
  }, [fetchProfile]);

  const updatePersona = useCallback(
    async (personality: PersonalityStyle) => {
      if (!profile) return;
      try {
        const updated = await ApiClient.updateBrainProfile({ activePersonality: personality });
        setProfile(updated);
      } catch (err) {
        console.error('[useBrainSettings] Update persona error:', err);
      }
    },
    [profile]
  );

  const updateSettings = useCallback(
    async (updates: Partial<BrainProfile>) => {
      try {
        const updated = await ApiClient.updateBrainProfile(updates);
        setProfile(updated);
      } catch (err) {
        console.error('[useBrainSettings] Update settings error:', err);
      }
    },
    []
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

