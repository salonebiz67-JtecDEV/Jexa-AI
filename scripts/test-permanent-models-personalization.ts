import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getModelSelection,
  saveModelSelection,
  resetModelSelection,
  mergeServerBrainProfileSafely,
} from '../shared/config/model-selection';
import { LocalConfigManager } from '../shared/config/local-config';
import { validateModelForRole, ProviderError } from '../shared/types/provider';
import { AIProviderRegistry } from '../ai/providers/registry';
import { ChatService } from '../backend/src/services/chat.service';
import { VoiceService } from '../backend/src/services/voice.service';
import { getServerUserPersonalization } from '../backend/src/brain/user-profile';
import { LocalGeminiService } from '../src/services/localGemini.service';
import { buildDirectLiveConnectConfig } from '../src/services/liveVoiceClient';
import { GeminiTextAIProvider } from '../ai/providers/gemini.provider';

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
  console.log('JEXA PERMANENT MODEL SELECTION & PERSONALIZATION TESTS');
  console.log('====================================================');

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

  // 3. Unconfigured gating across Chat, Voice TTS, Live Voice, and LocalGemini
  AIProviderRegistry.getInstance().setSelectedModels({
    textModel: '',
    backupModel: '',
    backupEnabled: false,
    voiceModel: '',
    liveModel: '',
  });
  LocalConfigManager.setOverride('GEMINI_API_KEY', 'test-dummy-key-1234567890');

  let chatGateErr: any = null;
  try {
    await ChatService.processMessage({
      conversationId: 'conv-gate-1',
      message: 'Hello',
    });
  } catch (e) {
    chatGateErr = e;
  }
  assert.ok(chatGateErr instanceof ProviderError);
  assert.equal(chatGateErr.code, 'MODEL_NOT_SELECTED');
  assert.equal(chatGateErr.statusCode, 400);

  let voiceGateErr: any = null;
  try {
    await VoiceService.synthesizeSpeech({ text: 'Hello' });
  } catch (e) {
    voiceGateErr = e;
  }
  assert.ok(voiceGateErr instanceof ProviderError);
  assert.equal(voiceGateErr.code, 'MODEL_NOT_SELECTED');
  assert.equal(voiceGateErr.statusCode, 400);

  await assert.rejects(
    () => LocalGeminiService.sendMessage({ message: 'Hi' }),
    (err: any) => err?.code === 'MODEL_NOT_SELECTED'
  );

  assert.throws(
    () => buildDirectLiveConnectConfig({ model: '', voiceId: 'aura' }),
    /No Live Voice model is selected/i
  );
  console.log('[3] Unconfigured model request gating (Chat, Voice, Live, LocalGemini): PASS');

  // 4. Persistence & safe server profile reconciliation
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

  // Older or timestamp-less server response must NOT overwrite local selection
  const afterStaleServer = mergeServerBrainProfileSafely({
    selectedTextModel: 'gemini-3.5-flash-lite',
    selectedBackupModel: 'gemini-3.1-flash-lite',
    backupEnabled: true,
    modelSelectionUpdatedAt: '2020-01-01T00:00:00.000Z',
  });
  assert.equal(afterStaleServer.primaryChatModel, 'gemini-4-hydrogen');
  assert.equal(afterStaleServer.backupChatModel, 'gemini-3.7-flash');
  assert.equal(afterStaleServer.backupEnabled, false);

  const afterTimestamplessServer = mergeServerBrainProfileSafely({
    selectedTextModel: 'gemini-3.5-flash-lite',
    backupEnabled: true,
  });
  assert.equal(afterTimestamplessServer.primaryChatModel, 'gemini-4-hydrogen');
  assert.equal(afterTimestamplessServer.backupEnabled, false);
  console.log('[4] Authoritative device persistence & server sync protection: PASS');

  // 5. Backup disabled vs enabled failover (never silently changes primary!)
  let failPrimary = true;
  let lastSystemInstruction = '';
  const origGenerate = GeminiTextAIProvider.prototype.generateResponse;
  try {
    GeminiTextAIProvider.prototype.generateResponse = async function (request: any) {
      lastSystemInstruction = request.systemPrompt || '';
      if (failPrimary && this.modelName === 'gemini-4-hydrogen') {
        throw new ProviderError('Service unavailable', 'gemini', 'PROVIDER_UNAVAILABLE', 503, this.modelName);
      }
      return {
        content: `Answered by ${this.modelName}`,
        provider: 'gemini',
        model: this.modelName,
        isMock: false,
        finishReason: 'stop',
        tokensUsed: {
          prompt: 100,
          completion: 20,
          total: 120,
          isEstimated: false,
          usageStatus: 'VERIFIED',
        },
      };
    };

    AIProviderRegistry.getInstance().setSelectedModels({
      textModel: 'gemini-4-hydrogen',
      backupModel: 'gemini-3.7-flash',
      backupEnabled: false,
    });

    // 5a. backupEnabled = false must NOT fail over
    await assert.rejects(
      () =>
        ChatService.processMessage({
          conversationId: 'conv-backup-off',
          message: 'Help me debug a Python API script for WASSCE study',
          textModel: 'gemini-4-hydrogen',
          backupModel: 'gemini-3.7-flash',
          backupEnabled: false,
        }),
      (err: any) => err?.statusCode === 503
    );
    assert.equal(getModelSelection().primaryChatModel, 'gemini-4-hydrogen', 'Primary must stay unchanged');

    // 5b. backupEnabled = true fails over to gemini-3.7-flash, but saved primaryChatModel stays gemini-4-hydrogen
    const recovered = await ChatService.processMessage({
      conversationId: 'conv-backup-on',
      message: 'Help me debug a Python API script for WASSCE study',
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
  } finally {
    GeminiTextAIProvider.prototype.generateResponse = origGenerate;
  }
  console.log('[5] Backup toggle enforcement & primary preservation on failover: PASS');

  // 6. Internal server personalization & zero client UI/storage leakage
  const serverProfile = getServerUserPersonalization();
  assert.ok(serverProfile.userContext.includes('John'));
  assert.ok(serverProfile.userContext.includes('WASSCE'));
  assert.ok(serverProfile.userContext.includes('Python'));
  assert.ok(serverProfile.userContext.includes('Android phone'));
  assert.ok(
    lastSystemInstruction.includes('John') || lastSystemInstruction.includes('WASSCE') || lastSystemInstruction.includes('Python'),
    'Backend system instruction must privately inject relevant server personalization'
  );

  // Verify zero client UI/storage leaks across src/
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

  // Verify SettingsDialog contains exact 6 sections
  const settingsContent = fs.readFileSync(path.resolve('src/components/dialogs/SettingsDialog.tsx'), 'utf8');
  for (const label of [
    'AI Models',
    'Voice & Speech',
    'Variables',
    'Developer Tools',
    'Memory & Conversations',
    'General',
  ]) {
    assert.ok(settingsContent.includes(label), `SettingsDialog must contain section '${label}'`);
  }
  assert.ok(settingsContent.includes('Choose a model'), 'SettingsDialog must include Choose a model placeholder');
  console.log('[6] Internal backend personalization & zero client leakage verified: PASS');

  // Clean up test overrides
  LocalConfigManager.clearOverrides();
  resetModelSelection();
  mockStorage.clear();

  console.log('====================================================');
  console.log('ALL PERMANENT MODEL & PERSONALIZATION TESTS PASSED');
  console.log('====================================================');
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
