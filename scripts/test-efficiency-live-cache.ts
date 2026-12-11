import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { assembleConversationContext } from '../ai/brain/context-handler';
import { DEFAULT_LIVE_MODEL, DEFAULT_VOICE_MODEL, ProviderError } from '../shared/types/provider';
import { LocalConfigManager } from '../shared/config/local-config';
import { UsageTracker } from '../backend/src/services/usage-tracker.service';
import { LocalUsageTracker } from '../src/services/localUsageTracker';
import { AudioPlayer } from '../src/services/audioPlayer';
import { localChatDb, buildAudioCacheKey } from '../src/services/localChatDb';
import {
  LIVE_INPUT_SAMPLE_RATE,
  LIVE_OUTPUT_SAMPLE_RATE,
  base64ToInt16Pcm,
  computeRms,
  float32ToInt16Pcm,
  int16ToBase64,
  int16ToFloat32,
  pcm16ByteLengthToSeconds,
  resampleFloat32,
  resolveGeminiPrebuiltVoiceName,
} from '../src/utils/pcmAudio';
import {
  buildDirectLiveConnectConfig,
  extractLiveServerEvents,
} from '../src/services/liveVoiceClient';
import {
  LiveVoiceBridge,
  authorizeLiveWebSocketUpgrade,
  mapLiveError,
} from '../backend/src/services/live-voice.service';
import { VoiceService } from '../backend/src/services/voice.service';
import { AIProviderRegistry } from '../ai/providers/registry';

// Recorded BEFORE baseline measurements prior to Priority 1 optimization:
const BEFORE_BASELINE = {
  hi: { sysChars: 3998, msgChars: 2, totalChars: 4000, estTok: 1000 },
  normalQuestion: { sysChars: 3998, msgChars: 47, totalChars: 4045, estTok: 1012 },
  aboutMeQuestion: { sysChars: 3571, msgChars: 27, totalChars: 3598, estTok: 900 },
  multiTopic: { sysChars: 3909, msgChars: 1410, totalChars: 5319, estTok: 1330, msgsSent: 16 },
};

const SAMPLE_ABOUT_ME = [
  'My name is Mohamed Kamara and I live in Freetown, Sierra Leone.',
  'I am building mobile web applications with TypeScript, React, and PostgreSQL.',
  'On weekends I love watching Premier League football and drinking strong black coffee.',
  'I prefer practical step-by-step engineering explanations without fluff.',
].join('\n');

const SAMPLE_BEHAVIOR = [
  'Keep explanations direct and structured.',
  'Avoid repetitive filler greetings and unnecessary emojis.',
  'When debugging, point out root causes first.',
].join('\n');

function measureContext(res: ReturnType<typeof assembleConversationContext>) {
  const sysChars = res.systemPrompt.length;
  const msgChars = res.formattedMessages.reduce((acc, m) => acc + m.content.length, 0);
  const totalChars = sysChars + msgChars;
  const estTok = Math.ceil(totalChars / 4);
  return {
    sysChars,
    msgChars,
    totalChars,
    estTok,
    msgsSent: res.formattedMessages.length,
    stats: res.contextStats,
  };
}

async function runTokenEfficiencyTests() {
  console.log('\n=== 1. PRIORITY 1: TOKEN EFFICIENCY & CONTEXT CONTINUITY ===');

  // Case 1: Casual greeting ("Hi") - standalone & no-tool path
  const hiCtx = assembleConversationContext({
    currentMessage: 'Hi',
    aboutMe: SAMPLE_ABOUT_ME,
    behaviorInstructions: SAMPLE_BEHAVIOR,
    includeTools: false,
    isStandaloneOnDevice: true,
  });
  const hiMetrics = measureContext(hiCtx);
  console.log(
    `[Hi] BEFORE: ${BEFORE_BASELINE.hi.totalChars} chars (~${BEFORE_BASELINE.hi.estTok} est tok) -> AFTER: ${hiMetrics.totalChars} chars (~${hiMetrics.estTok} est tok)`
  );
  assert(
    hiMetrics.totalChars < BEFORE_BASELINE.hi.totalChars * 0.4,
    `Expected Hi context to drop dramatically below 40% of before baseline, got ${hiMetrics.totalChars}`
  );
  assert.equal(hiMetrics.stats?.aboutMeIncludedChars, 0, 'Casual greeting should not dump full About Me');
  assert.equal(hiMetrics.stats?.includedToolsCount, 0, 'Casual greeting should attach 0 tools');

  // Case 2: Normal technical question (no personal topic, no tools needed)
  const normQ = 'What is the difference between TCP and UDP sockets?';
  const normCtx = assembleConversationContext({
    currentMessage: normQ,
    aboutMe: SAMPLE_ABOUT_ME,
    behaviorInstructions: SAMPLE_BEHAVIOR,
    includeTools: false,
    isStandaloneOnDevice: true,
  });
  const normMetrics = measureContext(normCtx);
  console.log(
    `[Normal Q] BEFORE: ${BEFORE_BASELINE.normalQuestion.totalChars} chars (~${BEFORE_BASELINE.normalQuestion.estTok} est tok) -> AFTER: ${normMetrics.totalChars} chars (~${normMetrics.estTok} est tok)`
  );
  assert(
    normMetrics.totalChars < BEFORE_BASELINE.normalQuestion.totalChars * 0.45,
    'Normal technical question context should be < 45% of baseline'
  );
  assert(
    (normMetrics.stats?.aboutMeIncludedChars || 0) <= 100,
    'Normal question should not pull unrelated bio lines like coffee/football'
  );

  // Case 3: Personal About Me question -> must retrieve relevant segment cleanly
  const bioQ = 'Remind me where I live and what language I use to build apps?';
  const bioCtx = assembleConversationContext({
    currentMessage: bioQ,
    aboutMe: SAMPLE_ABOUT_ME,
    behaviorInstructions: SAMPLE_BEHAVIOR,
    includeTools: false,
    isStandaloneOnDevice: true,
  });
  const bioMetrics = measureContext(bioCtx);
  console.log(
    `[AboutMe Q] BEFORE: ${BEFORE_BASELINE.aboutMeQuestion.totalChars} chars (~${BEFORE_BASELINE.aboutMeQuestion.estTok} est tok) -> AFTER: ${bioMetrics.totalChars} chars (~${bioMetrics.estTok} est tok)`
  );
  assert(bioCtx.systemPrompt.includes('Freetown'), 'Must retrieve Freetown residency for "where I live"');
  assert(bioCtx.systemPrompt.includes('TypeScript'), 'Must retrieve TypeScript stack for coding query');
  assert(!bioCtx.systemPrompt.includes('Premier League'), 'Should skip unrelated weekend hobby line');
  assert(
    bioMetrics.totalChars < BEFORE_BASELINE.aboutMeQuestion.totalChars * 0.65,
    'Relevant bio question should still save >35% input tokens'
  );

  // Case 4: Multi-topic continuation across 18 prior messages (>8-msg cap removed!) + deduplication
  const longHistory = [
    { role: 'user' as const, content: 'Let us design our auth service using PostgreSQL and Prisma ORM for durability.' },
    { role: 'assistant' as const, content: 'Agreed: we will use PostgreSQL with Prisma ORM and JWT refresh tokens for auth.' },
    { role: 'user' as const, content: 'Also check the CSS color palette for our dark slate sidebar header.' },
    { role: 'assistant' as const, content: 'Dark slate #07090e with emerald-500 accents looks clean.' },
    { role: 'user' as const, content: 'What is 14 * 12?' },
    { role: 'assistant' as const, content: '168.' },
    { role: 'user' as const, content: 'Can you format dates in ISO 8601?' },
    { role: 'assistant' as const, content: 'Sure, new Date().toISOString() outputs UTC ISO 8601 strings.' },
    { role: 'user' as const, content: 'Give me two healthy breakfast ideas.' },
    { role: 'assistant' as const, content: 'Oatmeal with berries or scrambled eggs with spinach.' },
    { role: 'user' as const, content: 'How do I debounce a search bar in React?' },
    { role: 'assistant' as const, content: 'Use a 300ms setTimeout inside useEffect with cleanup.' },
    { role: 'user' as const, content: 'Remind me what port Vite uses in dev?' },
    { role: 'assistant' as const, content: 'In this Express middleware setup it runs on port 3000.' },
    { role: 'user' as const, content: 'Should buttons use cursor-pointer?' },
    { role: 'assistant' as const, content: 'Yes, add cursor-pointer on interactive buttons.' },
    { role: 'user' as const, content: 'Keep responses concise.' },
    { role: 'assistant' as const, content: 'Got it, I will keep responses concise.' },
  ];
  const followUp = 'Let us continue where we stopped on that auth database schema decision earlier.';
  // Simulate history accidentally containing trailing duplicate current message
  const ctxWithDup = assembleConversationContext({
    currentMessage: followUp,
    history: [...longHistory, { role: 'user', content: followUp }],
    aboutMe: SAMPLE_ABOUT_ME,
    behaviorInstructions: SAMPLE_BEHAVIOR,
    includeTools: false,
    isStandaloneOnDevice: true,
  });
  const multiMetrics = measureContext(ctxWithDup);
  console.log(
    `[Multi-topic 18 msgs] BEFORE: ${BEFORE_BASELINE.multiTopic.totalChars} chars (~${BEFORE_BASELINE.multiTopic.estTok} est tok) -> AFTER: ${multiMetrics.totalChars} chars (~${multiMetrics.estTok} est tok), msgsSent=${multiMetrics.msgsSent}`
  );
  assert(
    ctxWithDup.systemPrompt.includes('Prisma') && ctxWithDup.systemPrompt.includes('PostgreSQL'),
    'Must retrieve earlier auth database decision beyond recent 10 messages!'
  );
  assert(
    ctxWithDup.systemPrompt.includes('[EARLIER CONTEXT]'),
    'Must build compact rolling summary for earlier messages'
  );
  const dupCount = ctxWithDup.formattedMessages.filter((m) => m.content === followUp).length;
  assert.equal(dupCount, 1, 'Current user message must appear exactly once (no duplication)');
  assert(multiMetrics.totalChars < BEFORE_BASELINE.multiTopic.totalChars * 0.75, 'Must reduce total chars vs baseline');

  // Case 5: Compact Live prompt test
  const liveCtx = assembleConversationContext({
    currentMessage: '[Live voice conversation started]',
    history: longHistory.slice(-4),
    aboutMe: SAMPLE_ABOUT_ME,
    behaviorInstructions: SAMPLE_BEHAVIOR,
    isVoiceMode: true,
    compactLive: true,
    includeTools: false,
    isStandaloneOnDevice: true,
  });
  assert(liveCtx.systemPrompt.length < 700, `Compact Live systemPrompt should stay < 700 chars, got ${liveCtx.systemPrompt.length}`);
  console.log(`[Compact Live Prompt] length=${liveCtx.systemPrompt.length} chars (PASS)`);
}

async function runLiveVoiceTests() {
  console.log('\n=== 2. PRIORITY 2: TRUE GEMINI LIVE AUDIO & BRIDGE TESTS ===');

  // 2a. Verify zero SpeechRecognition / fake TTS fallback inside Live modules
  const hookSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/hooks/useLiveVoice.ts'), 'utf8');
  const clientSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/liveVoiceClient.ts'), 'utf8');
  assert(!/SpeechRecognition/i.test(hookSrc), 'useLiveVoice.ts must NOT use Web SpeechRecognition');
  assert(!/requestVoiceSynthesis|voice_tts/i.test(hookSrc), 'useLiveVoice.ts must NOT fall back to TTS loop');
  assert(!/SpeechRecognition/i.test(clientSrc), 'liveVoiceClient.ts must NOT reference SpeechRecognition');

  // 2b. PCM16 resampling 48kHz -> 16kHz and roundtrip accuracy
  const sr48 = new Float32Array(480); // 10ms at 48kHz
  for (let i = 0; i < sr48.length; i++) {
    sr48[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.6;
  }
  const resampled16 = resampleFloat32(sr48, 48000, LIVE_INPUT_SAMPLE_RATE);
  assert.equal(resampled16.length, 160, '480 samples @ 48kHz must resample to 160 samples @ 16kHz');
  assert(computeRms(resampled16) > 0.35, 'Resampled sine wave must preserve signal energy');

  const pcm16 = float32ToInt16Pcm(resampled16);
  const b64 = int16ToBase64(pcm16);
  const decoded16 = base64ToInt16Pcm(b64);
  assert.equal(decoded16.length, pcm16.length, 'Base64 PCM16 roundtrip length must match exactly');
  for (let i = 0; i < pcm16.length; i++) {
    assert.equal(decoded16[i], pcm16[i], `PCM16 sample ${i} mismatch after base64 roundtrip`);
  }
  const backF32 = int16ToFloat32(decoded16);
  assert.equal(backF32.length, pcm16.length);
  assert(Math.abs(pcm16ByteLengthToSeconds(48000 * 2, LIVE_OUTPUT_SAMPLE_RATE) - 2.0) < 0.001);
  assert.equal(resolveGeminiPrebuiltVoiceName('aura'), 'Aoede');
  assert.equal(resolveGeminiPrebuiltVoiceName('atlas'), 'Fenrir');

  // 2c. Direct Live config & event parsing
  const directCfg = buildDirectLiveConnectConfig({
    model: DEFAULT_LIVE_MODEL,
    voiceId: 'lyra',
    history: [{ role: 'user', content: 'Hi Jexa' }],
  });
  assert.equal(directCfg.model, DEFAULT_LIVE_MODEL);
  assert.equal(directCfg.voiceName, 'Kore');
  assert.ok(directCfg.config.inputAudioTranscription);
  assert.ok(directCfg.config.outputAudioTranscription);

  const samplePcmB64 = int16ToBase64(new Int16Array([100, -200, 300]));
  const parsedEvent = extractLiveServerEvents({
    setupComplete: {},
    serverContent: {
      interrupted: true,
      turnComplete: true,
      inputTranscription: { text: 'Hello Jexa', finished: true },
      outputTranscription: { text: 'Hi there!', finished: true },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: samplePcmB64 } }],
      },
    },
    usageMetadata: { promptTokenCount: 120, responseTokenCount: 45, totalTokenCount: 165 },
  } as any);
  assert.equal(parsedEvent.setupComplete, true);
  assert.equal(parsedEvent.interrupted, true);
  assert.equal(parsedEvent.turnComplete, true);
  assert.equal(parsedEvent.inputTranscription?.text, 'Hello Jexa');
  assert.equal(parsedEvent.outputTranscription?.text, 'Hi there!');
  assert.equal(parsedEvent.audioChunks.length, 1);
  assert.equal(parsedEvent.usageMetadata?.totalTokenCount, 165);

  // 2d. Real Node HTTP + WebSocket bridge test (/api/live) with missing key honest error
  const prevApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  LocalConfigManager.clearOverrides();

  const authReject = await authorizeLiveWebSocketUpgrade({
    url: '/api/live?token=invalid.jwt.token',
    headers: {},
  } as any);
  assert.equal(authReject.allowed, false, 'Invalid Bearer token must be rejected on WS upgrade');
  assert.equal(authReject.statusCode, 401);

  const authAnon = await authorizeLiveWebSocketUpgrade({
    url: '/api/live',
    headers: {},
  } as any);
  assert.equal(authAnon.allowed, true, 'Default anonymous local Live access works when REQUIRE_AUTH_FOR_CHAT is unset');

  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/api/live' });
  LiveVoiceBridge.attachToWebSocketServer(wss);

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address() as any;
  const wsUrl = `ws://127.0.0.1:${addr.port}/api/live`;

  const wsMessages: any[] = [];
  await new Promise<void>((resolve, reject) => {
    const client = new WebSocket(wsUrl);
    client.on('open', () => {
      client.send(JSON.stringify({ type: 'start', model: DEFAULT_LIVE_MODEL, voiceId: 'aura' }));
    });
    client.on('message', (data) => {
      wsMessages.push(JSON.parse(data.toString()));
    });
    client.on('close', () => resolve());
    client.on('error', reject);
  });

  wss.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  if (prevApiKey) process.env.GEMINI_API_KEY = prevApiKey;

  const errMsg = wsMessages.find((m) => m.type === 'error');
  assert.ok(errMsg, 'Bridge must emit structured error when GEMINI_API_KEY is missing');
  assert.equal(errMsg.code, 'NOT_CONFIGURED');
  assert.equal(mapLiveError({ status: 429, message: 'RESOURCE_EXHAUSTED' }, DEFAULT_LIVE_MODEL).code, 'QUOTA_EXHAUSTED');

  console.log('[Live Voice] PCM16 resampling, Live config/event parsing, WS auth & honest error bridge PASS');
}

async function runAudioCacheAndHonestVoiceErrorTests() {
  console.log('\n=== 3 & 4. PRIORITY 3 & 4: AUDIO CACHE & HONEST VOICE ERRORS ===');

  LocalUsageTracker.reset();
  UsageTracker.resetForTesting();
  AudioPlayer.resetCacheTelemetry();
  await localChatDb.clearAllConversations();

  const conv = await localChatDb.createConversation('Voice Cache Test');
  const msg = await localChatDb.addMessage(conv.id, {
    role: 'assistant',
    content: 'Hello from **Jexa**! Visit https://example.com for more.',
    status: 'complete',
  });
  const cleanText = 'Hello from Jexa! Visit for more.';
  const requestedModel = DEFAULT_VOICE_MODEL; // e.g. gemini-3.8-flash-lite-tts
  const fallbackActualModel = 'gemini-3.8-flash-tts';

  // First check -> miss
  const miss1 = await localChatDb.getCachedAudio(msg.id, 'aura', requestedModel, cleanText);
  assert.equal(miss1, null, 'First speaker request must be a cache miss');

  // Synthesize & save keyed by requested model + storing actual fallback model
  const fakeWavBytes = new Uint8Array(2400).fill(7);
  const audioBlob = new Blob([fakeWavBytes], { type: 'audio/wav' });
  await localChatDb.saveCachedAudio({
    messageId: msg.id,
    conversationId: conv.id,
    voiceId: 'aura',
    model: requestedModel,
    actualModel: fallbackActualModel,
    text: cleanText,
    blob: audioBlob,
    mimeType: 'audio/wav',
  });

  // Repeat tap using requestedModel -> MUST HIT despite backend fallback!
  const hit1 = await localChatDb.getCachedAudio(msg.id, 'aura', requestedModel, cleanText);
  assert.ok(hit1, 'Second tap with requested model must hit cache even when backend fell back to another TTS model');
  assert.equal(hit1!.actualModel, fallbackActualModel);
  assert.equal(hit1!.blob.size, 2400);

  // Confirm cache hit increments AudioPlayer telemetry without recording Gemini API calls
  const beforeUsageCount = LocalUsageTracker.getSummary().totalEntriesRecorded;
  AudioPlayer.recordCacheHit();
  const afterUsageCount = LocalUsageTracker.getSummary().totalEntriesRecorded;
  assert.equal(afterUsageCount, beforeUsageCount, 'Cached playback must record 0 Gemini API calls or tokens');
  assert.equal(AudioPlayer.getSnapshot().cacheHits, 1);

  // Changing voice / model / text invalidates cleanly
  assert.equal(await localChatDb.getCachedAudio(msg.id, 'atlas', requestedModel, cleanText), null);
  assert.equal(await localChatDb.getCachedAudio(msg.id, 'aura', 'gemini-3.8-flash-tts', cleanText), null);
  assert.equal(await localChatDb.getCachedAudio(msg.id, 'aura', requestedModel, 'Edited text'), null);

  const statsBeforeDel = await localChatDb.getAudioCacheStats();
  assert.equal(statsBeforeDel.entryCount, 1);
  assert.equal(statsBeforeDel.totalBytes, 2400);

  // Deleting message removes cached audio too
  await localChatDb.deleteMessage(msg.id, conv.id);
  const statsAfterDel = await localChatDb.getAudioCacheStats();
  assert.equal(statsAfterDel.entryCount, 0, 'Deleting message must delete cached audio clip');

  // Check honest error when VoiceService fails (no silent WAV fallback!)
  const origGetVoice = AIProviderRegistry.getInstance().getVoiceProvider;
  try {
    (AIProviderRegistry.getInstance() as any).getVoiceProvider = () => ({
      providerType: 'gemini',
      modelName: DEFAULT_VOICE_MODEL,
      isConfigured: true,
      async synthesizeSpeech() {
        throw new ProviderError(
          'Gemini Voice (gemini-3.8-flash-lite-tts) quota exhausted.',
          'gemini',
          'QUOTA_EXHAUSTED',
          429,
          DEFAULT_VOICE_MODEL
        );
      },
    });

    let caught429: any = null;
    try {
      await VoiceService.synthesizeSpeech({ text: 'Test quota error', voiceId: 'aura', model: DEFAULT_VOICE_MODEL });
    } catch (e) {
      caught429 = e;
    }
    assert.ok(caught429 instanceof ProviderError, '429 must throw ProviderError instead of returning fake silent WAV');
    assert.equal(caught429.statusCode, 429);
    assert.equal(caught429.code, 'QUOTA_EXHAUSTED');

    (AIProviderRegistry.getInstance() as any).getVoiceProvider = () => ({
      providerType: 'gemini',
      modelName: DEFAULT_VOICE_MODEL,
      isConfigured: true,
      async synthesizeSpeech() {
        throw new Error('Request timed out on socket');
      },
    });
    let caughtTimeout: any = null;
    try {
      await VoiceService.synthesizeSpeech({ text: 'Test timeout error', voiceId: 'aura', model: DEFAULT_VOICE_MODEL });
    } catch (e) {
      caughtTimeout = e;
    }
    assert.ok(caughtTimeout instanceof ProviderError, 'Timeout must throw ProviderError instead of returning fake silent WAV');
    assert.equal(caughtTimeout.statusCode, 504);
    assert.equal(caughtTimeout.code, 'VOICE_TIMEOUT');
  } finally {
    AIProviderRegistry.getInstance().getVoiceProvider = origGetVoice;
  }

  // Verify buildAudioCacheKey determinism
  assert.equal(
    buildAudioCacheKey('m1', 'Aura', 'gemini-3.8-flash-lite-tts', 'Hi').cacheKey,
    buildAudioCacheKey('m1', 'aura', 'GEMINI-3.8-FLASH-LITE-TTS', ' Hi ').cacheKey
  );

  // Verify live_voice usage accounting separation (verified vs estimated vs unknown)
  UsageTracker.recordAICall({
    provider: 'gemini',
    model: DEFAULT_LIVE_MODEL,
    purpose: 'live_voice',
    promptTokens: 300,
    completionTokens: 120,
    totalTokens: 420,
    usageStatus: 'VERIFIED',
    durationMs: 1100,
    status: 'ok',
  });
  UsageTracker.recordAICall({
    provider: 'gemini',
    model: DEFAULT_VOICE_MODEL,
    purpose: 'voice_tts',
    promptChars: 80,
    completionChars: 40,
    durationMs: 400,
    status: 'ok',
  });
  const usageSummary = UsageTracker.getSummary();
  assert.equal(usageSummary.verified.totalTokens, 420);
  assert.equal(usageSummary.byPurpose.live_voice.totalTokens, 420);
  assert(usageSummary.estimated.totalTokens > 0, 'Estimated voice call stored in estimated bucket only');

  console.log('[Cache & Honest Voice Errors] Fallback-safe cache hit, delete cleanup, honest 429/504, & live_voice tracking PASS');
}

async function main() {
  await runTokenEfficiencyTests();
  await runLiveVoiceTests();
  await runAudioCacheAndHonestVoiceErrorTests();
  console.log('\nALL VNEXT TESTS PASSED.');
}

main().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
