import { TextProviderType, VoiceProviderType } from './provider';

export type PersonalityStyle = 'empathetic_companion' | 'deep_thinker' | 'creative_muse' | 'executive_partner';

export interface BrainProfile {
  id: string;
  name: string;
  tagline: string;
  creator: string;
  version: string;
  activePersonality: PersonalityStyle;
  selectedTextProvider?: TextProviderType;
  selectedTextModel?: string;
  selectedBackupModel?: string;
  backupEnabled?: boolean;
  selectedVoiceProvider?: VoiceProviderType;
  selectedVoiceModel?: string;
  selectedLiveModel?: string;
  modelSelectionUpdatedAt?: string | null;
  theme?: 'dark' | 'midnight' | 'obsidian' | 'light' | 'system';
  traits: string[];
  toneParameters: {
    warmth: number;       // 0 to 1
    humor: number;        // 0 to 1
    conciseness: number;  // 0 to 1
    curiosity: number;    // 0 to 1
  };
  voiceSettings: {
    voiceId: string;
    speed: number;
    pitch: number;
    autoSpeak: boolean;
  };
}

export interface PersonalityDefinition {
  id: PersonalityStyle;
  label: string;
  description: string;
  tone: string;
  systemPromptModifier: string;
  greetingExample: string;
}
