export type PredefinedVariableKey = 'GEMINI_API_KEY' | 'TAVILY_API_KEY';

export type VariableVerificationStatus =
  | 'not_configured'
  | 'saved'
  | 'testing'
  | 'verified'
  | 'invalid';

export interface PredefinedVariableDefinition {
  key: PredefinedVariableKey;
  friendlyName: string;
  description: string;
  required: boolean;
  supportsTest: boolean;
  placeholder: string;
  docsHint: string;
}

export interface VariableStatusRecord {
  status: Exclude<VariableVerificationStatus, 'testing'>;
  lastTestedAt?: number;
  lastError?: string;
}

export const PREDEFINED_VARIABLES: readonly PredefinedVariableDefinition[] = [
  {
    key: 'GEMINI_API_KEY',
    friendlyName: 'Google Gemini API Key',
    description:
      'Required for on-device AI chat, streaming replies, Neural Voice TTS, and Gemini Live Voice.',
    required: true,
    supportsTest: true,
    placeholder: 'AIzaSy...',
    docsHint: 'Get your key from Google AI Studio (generativelanguage.googleapis.com).',
  },
  {
    key: 'TAVILY_API_KEY',
    friendlyName: 'Tavily Search API Key',
    description:
      'Optional key for live web search and article link extraction directly from your device.',
    required: false,
    supportsTest: true,
    placeholder: 'tvly-...',
    docsHint: 'Get a free Tavily API key at app.tavily.com.',
  },
] as const;

const PREDEFINED_KEYS_SET = new Set<string>(PREDEFINED_VARIABLES.map((v) => v.key));

export function isPredefinedVariableKey(key: string): key is PredefinedVariableKey {
  return PREDEFINED_KEYS_SET.has((key || '').trim());
}

export function getPredefinedVariableDef(key: PredefinedVariableKey): PredefinedVariableDefinition {
  const found = PREDEFINED_VARIABLES.find((v) => v.key === key);
  if (!found) {
    throw new Error(`Unsupported variable key: ${key}`);
  }
  return found;
}
