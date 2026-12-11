import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getModelSelection,
  saveModelSelection,
  resetModelSelection,
  mergeServerBrainProfileSafely,
  hydrateModelSelection,
} from '../shared/config/model-selection';
import { LocalConfigManager } from '../shared/config/local-config';
import { validateModelForRole } from '../shared/types/provider';
import { LocalGeminiService, LocalGeminiError } from '../src/services/localGemini.service';
import { buildDirectLiveConnectConfig } from '../src/services/liveVoiceClient';
import {
  PREDEFINED_VARIABLES,
  isPredefinedVariableKey,
} from '../src/config/predefinedVariables';
import {
  initVariablesStorage,
  savePredefinedVariableValue,
  deletePredefinedVariableValue,
  getPredefinedVariableEntries,
  getVariable,
} from '../src/services/variablesStorage';

// Mock browser window/localStorage for Node test environment
const mockStorage = new Map<string, string>();
(globalThis as any).window = {
  localStorage: {
    getItem: (k: string) => (mockStorage.has(k) ? mockStorage.get(k)! : null),
    setItem: (k: string, v: string) => mockStorage.set(k, String(v)),
    removeItem: (k: string) => mockStorage.delete(k),
    clear: () => mockStorage.clear(),
  },
  dispatchEvent: () => true,
  CustomEvent: class CustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  },
};
(globalThis as any).localStorage = (globalThis as any).window.localStorage;

async function runTests() {
  console.log('====================================================');
  console.log('JEXA PERMANENT MODEL SELECTION & SERVERLESS REGISTRY TESTS');
  console.log('====================================================');

  const originalFetch = globalThis.fetch;

  try {
    // 1. Fresh install has empty models (Choose a model) & backup disabled
    resetModelSelection();
    mockStorage.clear();
    const fresh = getModelSelection();
    assert.equal(fresh.primaryChatModel, '', 'Fresh primaryChatModel must be empty');
    assert.equal(fresh.backupChatModel, '', 'Fresh backupChatModel must be empty');
    assert.equal(fresh.backupEnabled, false, 'Fresh backupEnabled must be false');
    assert.equal(fresh.voiceTtsModel, '', 'Fresh voiceTtsModel must be empty');
    assert.equal(fresh.liveVoiceModel, '', 'Fresh liveVoiceModel must be empty');
    assert.equal(fresh.voicePersona, 'aura', 'Default persona is aura');
    assert.equal(fresh.updatedAt, null, 'Fresh updatedAt must be null');

    const freshCfg = LocalConfigManager.getGeminiConfig();
    assert.equal(freshCfg.textModel, '', 'LocalConfigManager must not inject default textModel');
    assert.equal(freshCfg.voiceModel, '', 'LocalConfigManager must not inject default voiceModel');
    assert.equal(freshCfg.liveModel, '', 'LocalConfigManager must not inject default liveModel');
    assert.equal(freshCfg.backupEnabled, false);
    console.log('[1] Fresh install empty model state (no silent defaults): PASS');

    // 2. Role compatibility & retired model validation
    assert.equal(validateModelForRole('', 'chat').code, 'MODEL_NOT_SELECTED');
    assert.equal(validateModelForRole('gemini-2.0-flash', 'chat').code, 'RETIRED_MODEL');
    assert.equal(validateModelForRole('gemini-1.5-pro', 'chat').code, 'RETIRED_MODEL');
    assert.equal(validateModelForRole('gemini-3.8-flash-lite-tts', 'chat').code, 'INVALID_MODEL_TYPE');
    assert.equal(validateModelForRole('gemini-3.8-live', 'chat').code, 'INVALID_MODEL_TYPE');
    assert.equal(validateModelForRole('gemini-3.8-flash', 'tts').code, 'INVALID_MODEL_TYPE');
    assert.equal(validateModelForRole('gemini-3.8-flash', 'live').code, 'INVALID_MODEL_TYPE');
    assert.equal(validateModelForRole('gemini-4-hydrogen', 'chat').valid, true);
    assert.equal(validateModelForRole('custom/my-gemini-3.8-tuned', 'chat').valid, true);
    assert.equal(validateModelForRole('gemini-3.8-flash-tts', 'tts').valid, true);
    assert.equal(validateModelForRole('gemini-3.8-live', 'live').valid, true);
    console.log('[2] Role compatibility & retired model validation: PASS');

    // 3. Unconfigured gating across Chat, Voice TTS, and Live Voice
    LocalConfigManager.setOverride('GEMINI_API_KEY', 'test-dummy-key-1234567890');

    await assert.rejects(
      () => LocalGeminiService.sendMessage({ message: 'Hi' }),
      (err: any) => err?.code === 'MODEL_NOT_SELECTED' && err?.status === 400
    );

    await assert.rejects(
      () => LocalGeminiService.synthesizeSpeechBlob({ text: 'Hello' }),
      (err: any) => err?.code === 'MODEL_NOT_SELECTED' && err?.status === 400
    );

    assert.throws(
      () => buildDirectLiveConnectConfig({ model: '', voiceId: 'aura' }),
      /No Live Voice model is selected/i
    );
    console.log('[3] Unconfigured model request gating (Chat, Voice TTS, Live Voice): PASS');

    // 4. Persistence, hydration & stale profile merge safety
    const saved = saveModelSelection({
      primaryChatModel: 'gemini-4-hydrogen',
      backupChatModel: 'gemini-3.7-flash',
      backupEnabled: false,
      voiceTtsModel: 'gemini-3.8-flash-tts',
      liveVoiceModel: 'gemini-3.8-live',
      voicePersona: 'lyra',
    });
    assert.equal(saved.primaryChatModel, 'gemini-4-hydrogen');
    assert.equal(saved.backupChatModel, 'gemini-3.7-flash');
    assert.equal(saved.backupEnabled, false);
    assert.equal(saved.voiceTtsModel, 'gemini-3.8-flash-tts');
    assert.equal(saved.liveVoiceModel, 'gemini-3.8-live');
    assert.equal(saved.voicePersona, 'lyra');

    const afterStale = mergeServerBrainProfileSafely({
      selectedTextModel: 'gemini-3.5-flash-lite',
      selectedBackupModel: 'gemini-3.1-flash-lite',
      backupEnabled: true,
      modelSelectionUpdatedAt: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(afterStale.primaryChatModel, 'gemini-4-hydrogen');
    assert.equal(afterStale.backupChatModel, 'gemini-3.7-flash');
    assert.equal(afterStale.backupEnabled, false);

    const afterTimestampless = mergeServerBrainProfileSafely({
      selectedTextModel: 'gemini-3.5-flash-lite',
      backupEnabled: true,
    });
    assert.equal(afterTimestampless.primaryChatModel, 'gemini-4-hydrogen');
    assert.equal(afterTimestampless.backupEnabled, false);

    const hydrated = hydrateModelSelection(saved);
    assert.equal(hydrated.primaryChatModel, 'gemini-4-hydrogen');
    assert.equal(hydrated.liveVoiceModel, 'gemini-3.8-live');
    console.log('[4] Authoritative device persistence & merge protection: PASS');

    // 5. Backup disabled vs enabled failover (never silently changes primary!)
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('models/gemini-4-hydrogen:')) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: 'Service unavailable', status: 'UNAVAILABLE' } }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Answered by gemini-3.7-flash' }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    // 5a. backupEnabled = false must NOT fail over
    await assert.rejects(
      () =>
        LocalGeminiService.sendMessage({
          conversationId: 'conv-backup-off',
          message: 'Help me debug a TypeScript script',
          textModel: 'gemini-4-hydrogen',
          backupModel: 'gemini-3.7-flash',
          backupEnabled: false,
        }),
      (err: any) => err instanceof LocalGeminiError && err.status === 503
    );
    assert.equal(getModelSelection().primaryChatModel, 'gemini-4-hydrogen', 'Primary must stay unchanged');

    // 5b. backupEnabled = true fails over to gemini-3.7-flash, but saved primaryChatModel stays gemini-4-hydrogen
    const recovered = await LocalGeminiService.sendMessage({
      conversationId: 'conv-backup-on',
      message: 'Help me debug a TypeScript script',
      textModel: 'gemini-4-hydrogen',
      backupModel: 'gemini-3.7-flash',
      backupEnabled: true,
    });
    assert.equal(recovered.message.metadata?.model, 'gemini-3.7-flash');
    assert.equal(recovered.message.metadata?.fallbackUsed, true);
    assert.equal(
      getModelSelection().primaryChatModel,
      'gemini-4-hydrogen',
      'Failover must NEVER overwrite saved primaryChatModel'
    );
    console.log('[5] Backup toggle enforcement & primary preservation on failover: PASS');

    // 6. Predefined Variables Registry discipline (no arbitrary names, no model names as keys)
    const keys = PREDEFINED_VARIABLES.map((v) => v.key);
    assert.deepEqual(keys, ['GEMINI_API_KEY', 'TAVILY_API_KEY', 'JEXA_SOURCE_SERVER_URL']);
    assert.equal(isPredefinedVariableKey('GEMINI_API_KEY'), true);
    assert.equal(isPredefinedVariableKey('TAVILY_API_KEY'), true);
    assert.equal(isPredefinedVariableKey('JEXA_SOURCE_SERVER_URL'), true);
    assert.equal(isPredefinedVariableKey('TEXT_AI_MODEL'), false, 'Models must not be API-key variables');
    assert.equal(isPredefinedVariableKey('VOICE_AI_MODEL'), false, 'Models must not be API-key variables');
    assert.equal(isPredefinedVariableKey('BACKEND_URL'), false, 'Obsolete backend URLs must not be registered');

    await initVariablesStorage();
    await savePredefinedVariableValue('GEMINI_API_KEY', 'AIzaTestValueOnly1234567890');
    assert.equal(getVariable('GEMINI_API_KEY'), 'AIzaTestValueOnly1234567890');
    const geminiEntry = getPredefinedVariableEntries().find((e) => e.key === 'GEMINI_API_KEY');
    assert.ok(geminiEntry?.configured);
    assert.equal(geminiEntry?.status, 'saved');
    await deletePredefinedVariableValue('GEMINI_API_KEY');
    assert.equal(getVariable('GEMINI_API_KEY'), undefined);
    console.log('[6] Predefined API-key registry & value-only lifecycle: PASS');

    // 7. Verify zero client UI/storage leaks & SettingsDialog sections
    const filesToInspect = [
      path.resolve('src/components/dialogs/SettingsDialog.tsx'),
      path.resolve('src/components/panels/ToolsPanel.tsx'),
      path.resolve('src/services/storage.ts'),
      path.resolve('src/components/chat/MessageItem.tsx'),
    ];
    for (const filePath of filesToInspect) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        /jexa_about_me|jexa_behavior_instructions|How Jexa should behave|Personalize Jexa|WASSCE|JTEC|Johnny/i.test(content),
        false,
        `Frontend file ${path.basename(filePath)} must not expose About me storage, UI, or private profile lines`
      );
    }

    const settingsContent = fs.readFileSync(path.resolve('src/components/dialogs/SettingsDialog.tsx'), 'utf8');
    for (const label of [
      'AI & Models',
      'Voice & Speech',
      'Personalization',
      'Memory',
      'Notifications',
      'Appearance',
      'Application',
    ]) {
      assert.ok(settingsContent.includes(label), `SettingsDialog must contain section '${label}'`);
    }
    assert.equal(
      settingsContent.includes("id: 'variables'"),
      false,
      'Variables category must be removed from SettingsDialog'
    );
    assert.ok(settingsContent.includes('Choose a model'), 'SettingsDialog must include Choose a model placeholder');
    console.log('[7] Frontend leak checks & 7 Settings categories verified: PASS');

    console.log('====================================================');
    console.log('ALL PERMANENT MODEL & SERVERLESS REGISTRY TESTS PASSED');
    console.log('====================================================');
  } finally {
    globalThis.fetch = originalFetch;
    LocalConfigManager.clearOverrides();
    resetModelSelection();
    mockStorage.clear();
  }
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
