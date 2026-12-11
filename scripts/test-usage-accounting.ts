import assert from 'node:assert/strict';
import { GeminiTextAIProvider } from '../ai/providers/gemini.provider';
import { AIProviderRegistry } from '../ai/providers/registry';
import { ChatService } from '../backend/src/services/chat.service';
import { UsageTracker } from '../backend/src/services/usage-tracker.service';
import { LocalConfigManager } from '../shared/config/local-config';
import { LocalGeminiService } from '../src/services/localGemini.service';
import { LocalUsageTracker } from '../src/services/localUsageTracker';

type GenerateContentHandler = (req: any) => Promise<any>;

let activeGenerateContentHandler: GenerateContentHandler = async () => ({
  text: 'ok',
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
});

function createStubGoogleGenAI() {
  return {
    models: {
      generateContent: async (req: any) => activeGenerateContentHandler(req),
      generateContentStream: async function* (req: any) {
        const res = await activeGenerateContentHandler(req);
        yield res;
      },
    },
  };
}

function makeSseResponse(events: any[]): Response {
  const sseBody = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('');
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseBody));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function runTests() {
  console.log('====================================================');
  console.log('JEXA AI TOKEN USAGE & API CALL ACCOUNTING TEST SUITE');
  console.log('====================================================\n');

  const originalSyncClient = (GeminiTextAIProvider.prototype as any).syncClientFromConfig;
  const originalFetch = globalThis.fetch;

  const report: Record<string, 'PASS' | 'FAIL'> = {};

  try {
    // Configure deterministic stub GoogleGenAI client on GeminiTextAIProvider
    LocalConfigManager.setOverride('GEMINI_API_KEY', 'test-dummy-gemini-key');
    LocalConfigManager.setOverride('TEXT_AI_MODEL', 'gemini-3.8-flash');
    LocalConfigManager.setOverride('BACKUP_AI_MODEL', 'gemini-3.8-flash-lite');

    const stubAi = createStubGoogleGenAI();
    (GeminiTextAIProvider.prototype as any).syncClientFromConfig = function () {
      this.ai = stubAi;
      this.activeApiKey = 'test-dummy-gemini-key';
      this.isConfigured = true;
      this.lastError = undefined;
      return stubAi;
    };

    // Reload registry so primary/backup providers bind with test config
    AIProviderRegistry.reload();

    // ------------------------------------------------------------------------
    // TEST 1: Simple "Hi" message via ChatService.processMessage
    // ------------------------------------------------------------------------
    console.log('[Test 1] Simple "Hi" message...');
    UsageTracker.resetForTesting();
    activeGenerateContentHandler = async () => ({
      text: 'Hey! Good to hear from you.',
      usageMetadata: {
        promptTokenCount: 412,
        candidatesTokenCount: 9,
        totalTokenCount: 421,
      },
    });

    const hiMsgId = 'msg-test-hi-001';
    const hiRes = await ChatService.processMessage({
      conversationId: 'conv-hi-1',
      messageId: hiMsgId,
      message: 'Hi',
      textProvider: 'gemini',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
    });

    const summary1 = UsageTracker.getSummary();
    assert.equal(hiRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(hiRes.message.metadata?.tokensEstimated, false);
    assert.equal(hiRes.message.metadata?.tokens, 421);
    assert.equal(summary1.verified.promptTokens, 412);
    assert.equal(summary1.verified.completionTokens, 9);
    assert.equal(summary1.verified.totalTokens, 421);
    assert.equal(summary1.verified.requests, 1);
    assert.equal(summary1.estimated.totalTokens, 0);
    assert.equal(summary1.callsPerMessage, 1);
    assert.equal(summary1.uniqueMessagesCount, 1);
    assert.equal(summary1.messageGroups[0].messageId, hiMsgId);
    assert.equal(summary1.messageGroups[0].apiCallsCount, 1);
    console.log('  PASS -> Verified exact Gemini usageMetadata (412 in / 9 out / 421 total) grouped under messageId.');
    report['1. Simple "Hi" message'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 2: Long conversation (20 turns)
    // ------------------------------------------------------------------------
    console.log('[Test 2] Long conversation (20 history turns)...');
    UsageTracker.resetForTesting();
    let capturedPromptMessageCount = 0;
    activeGenerateContentHandler = async (req: any) => {
      capturedPromptMessageCount = Array.isArray(req.contents) ? req.contents.length : 0;
      return {
        text: 'Based on our earlier points, here is the next step.',
        usageMetadata: {
          promptTokenCount: 2850,
          candidatesTokenCount: 64,
          totalTokenCount: 2914,
        },
      };
    };

    const longHistory = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i + 1}: discussing project Milestone ${Math.floor(i / 2) + 1} architecture details.`,
    }));

    const longMsgId = 'msg-test-long-002';
    const longRes = await ChatService.processMessage({
      conversationId: 'conv-long-2',
      messageId: longMsgId,
      message: 'Summarize the key decisions we made so far.',
      history: longHistory,
      textProvider: 'gemini',
      textModel: 'gemini-3.8-flash',
    });

    const summary2 = UsageTracker.getSummary();
    assert.ok(capturedPromptMessageCount >= 2, 'Expected history turns forwarded cleanly');
    assert.equal(longRes.message.metadata?.tokens, 2914);
    assert.equal(longRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(summary2.verified.totalTokens, 2914);
    assert.equal(summary2.verified.requests, 1);
    assert.equal(summary2.messageGroups[0].messageId, longMsgId);
    console.log(`  PASS -> Long conversation (${capturedPromptMessageCount} turns sent) recorded 2,914 verified tokens accurately.`);
    report['2. Long conversation'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 3: Tool-calling request (multi-step invocation + tool execution exclusion)
    // ------------------------------------------------------------------------
    console.log('[Test 3] Tool-calling request (multi-round + separate tool accounting)...');
    UsageTracker.resetForTesting();
    let roundIdx = 0;
    activeGenerateContentHandler = async () => {
      roundIdx++;
      if (roundIdx === 1) {
        return {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'system_time',
                      args: { timezone: 'UTC' },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 700,
            candidatesTokenCount: 20,
            totalTokenCount: 720,
          },
        };
      }
      return {
        text: 'The current UTC time was checked using system_time.',
        usageMetadata: {
          promptTokenCount: 840,
          candidatesTokenCount: 30,
          totalTokenCount: 870,
        },
      };
    };

    const toolMsgId = 'msg-test-tool-003';
    const toolRes = await ChatService.processMessage({
      conversationId: 'conv-tool-3',
      messageId: toolMsgId,
      message: 'What is the current UTC time? Check with your clock tool.',
      textProvider: 'gemini',
      textModel: 'gemini-3.8-flash',
    });

    const summary3 = UsageTracker.getSummary();
    assert.ok(toolRes.message.content.includes('system_time'));
    assert.equal(summary3.verified.requests, 2, 'Should record both Gemini tool_round calls separately');
    assert.equal(summary3.verified.promptTokens, 1540);
    assert.equal(summary3.verified.completionTokens, 50);
    assert.equal(summary3.verified.totalTokens, 1590);
    assert.equal(summary3.overall.requests, 2, 'Tool execution MUST NOT inflate Gemini API call count');
    assert.equal(summary3.toolExecutionsCount, 1, 'Tool execution should be tracked separately');
    assert.equal(summary3.callsPerMessage, 2);
    assert.equal(summary3.messageGroups[0].apiCallsCount, 2);
    assert.equal(summary3.messageGroups[0].toolExecutionsCount, 1);
    console.log('  PASS -> 2 Gemini API calls (720 + 870 = 1590 verified tok) + 1 separate tool execution grouped under messageId.');
    report['3. Tool-calling request'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 4: Failed API request (without usageMetadata vs with usageMetadata)
    // ------------------------------------------------------------------------
    console.log('[Test 4] Failed API request (UNKNOWN vs failed with provider usage)...');
    UsageTracker.resetForTesting();
    const provider4 = new GeminiTextAIProvider('gemini-3.8-flash');

    // 4a: 400 Bad Request without usageMetadata
    activeGenerateContentHandler = async () => {
      const err: any = new Error('Invalid argument in request payload');
      err.status = 400;
      throw err;
    };

    await assert.rejects(
      () =>
        provider4.generateResponse({
          model: 'gemini-3.8-flash',
          systemPrompt: 'System prompt',
          messages: [{ role: 'user', content: 'This fails with 400' }],
          purpose: 'chat',
          messageId: 'msg-fail-4a',
        }),
      (e: any) => (e.statusCode ?? e.status) === 400
    );

    let summary4 = UsageTracker.getSummary();
    assert.equal(summary4.verified.totalTokens, 0, 'Failed call without usageMetadata must not add to verified tokens');
    assert.equal(summary4.estimated.totalTokens, 0, 'Failed call must not be fabricated as estimated usage');
    assert.equal(summary4.unknown.requests, 1);
    assert.equal(summary4.unknown.failedRequests, 1);
    assert.equal(summary4.failedCalls[0].statusLabel, 'UNKNOWN');
    assert.equal(summary4.failedCalls[0].totalTokens, 0);

    // 4b: Failed request WITH provider-returned usageMetadata
    activeGenerateContentHandler = async () => {
      const err: any = new Error('SAFETY filter triggered during generation');
      err.status = 400;
      err.usageMetadata = {
        promptTokenCount: 35,
        candidatesTokenCount: 0,
        totalTokenCount: 35,
      };
      throw err;
    };

    await assert.rejects(
      () =>
        provider4.generateResponse({
          model: 'gemini-3.8-flash',
          systemPrompt: 'System prompt',
          messages: [{ role: 'user', content: 'Safety blocked' }],
          purpose: 'chat',
          messageId: 'msg-fail-4b',
        }),
      (e: any) => (e.statusCode ?? e.status) === 400
    );

    summary4 = UsageTracker.getSummary();
    assert.equal(summary4.failedCalls.length, 2);
    assert.equal(summary4.failedCalls[0].statusLabel, 'VERIFIED');
    assert.equal(summary4.failedCalls[0].totalTokens, 35);
    assert.equal(summary4.verified.totalTokens, 35, 'Provider-supplied failure usage should be preserved');
    console.log('  PASS -> Failed without usage -> UNKNOWN (0 tok); failed WITH provider usageMetadata -> preserved as VERIFIED (35 tok).');
    report['4. Failed API request'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 5: Primary-model failure -> Backup-model success failover
    // ------------------------------------------------------------------------
    console.log('[Test 5] Primary failure -> Backup success failover...');
    UsageTracker.resetForTesting();
    activeGenerateContentHandler = async (req: any) => {
      if (req.model === 'gemini-3.8-flash') {
        const err: any = new Error('Service temporarily overloaded (503)');
        err.status = 503;
        throw err;
      }
      return {
        text: 'Recovered cleanly via backup model.',
        usageMetadata: {
          promptTokenCount: 250,
          candidatesTokenCount: 15,
          totalTokenCount: 265,
        },
      };
    };

    const failoverMsgId = 'msg-failover-005';
    const failoverRes = await ChatService.processMessage({
      conversationId: 'conv-failover-5',
      messageId: failoverMsgId,
      message: 'Explain why retry budgets matter.',
      textProvider: 'gemini',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
      backupEnabled: true,
    });

    const summary5 = UsageTracker.getSummary();
    assert.equal(failoverRes.message.metadata?.model, 'gemini-3.8-flash-lite');
    assert.equal(failoverRes.message.metadata?.fallbackUsed, true);
    assert.equal(failoverRes.message.metadata?.usageStatus, 'VERIFIED');

    // Note: GeminiTextAIProvider has 1 internal transient retry on 503 before failing over, OR single fail + backup
    assert.ok(summary5.overall.requests >= 2, 'Primary attempt(s) and backup attempt must all be recorded separately');
    assert.ok(summary5.failedCalls.length >= 1, 'Failed primary attempt(s) recorded');
    assert.equal(summary5.verified.totalTokens, 265, 'Only backup verified tokens counted in verified total');
    assert.equal(summary5.estimated.totalTokens, 0);
    assert.equal(summary5.uniqueMessagesCount, 1);

    const grp5 = summary5.messageGroups[0];
    assert.equal(grp5.messageId, failoverMsgId);
    assert.equal(grp5.hasFailover, true);
    assert.ok(grp5.modelsUsed.includes('gemini-3.8-flash'));
    assert.ok(grp5.modelsUsed.includes('gemini-3.8-flash-lite'));
    const backupCall = grp5.calls.find((c) => c.model === 'gemini-3.8-flash-lite' && c.status === 'ok');
    assert.ok(backupCall, 'Backup success call present in message group');
    assert.equal(backupCall!.isFailover, true);
    assert.equal(backupCall!.failoverFromModel, 'gemini-3.8-flash');
    console.log(`  PASS -> Failover recorded ${grp5.apiCallsCount} API calls under ${failoverMsgId} (${grp5.failedCalls} failed primary + 1 backup VERIFIED).`);
    report['5. Primary fail -> Backup failover'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 6 & 7: Provider response WITH usageMetadata vs WITHOUT usageMetadata
    // ------------------------------------------------------------------------
    console.log('[Test 6 & 7] Response WITH usageMetadata vs WITHOUT usageMetadata...');
    UsageTracker.resetForTesting();
    const provider67 = new GeminiTextAIProvider('gemini-3.8-flash');

    // Test 6: WITH usageMetadata
    activeGenerateContentHandler = async () => ({
      text: 'Verified usage response.',
      usageMetadata: {
        promptTokenCount: 120,
        candidatesTokenCount: 45,
        totalTokenCount: 165,
      },
    });

    const resWithMeta = await provider67.generateResponse({
      model: 'gemini-3.8-flash',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'With metadata' }],
      purpose: 'chat',
      messageId: 'msg-meta-6',
    });

    assert.equal(resWithMeta.tokensUsed?.usageStatus, 'VERIFIED');
    assert.equal(resWithMeta.tokensUsed?.isEstimated, false);
    assert.equal(resWithMeta.tokensUsed?.total, 165);

    const summaryAfter6 = UsageTracker.getSummary();
    assert.equal(summaryAfter6.verified.totalTokens, 165);
    assert.equal(summaryAfter6.estimated.totalTokens, 0);

    // Test 7: WITHOUT usageMetadata
    activeGenerateContentHandler = async () => ({
      text: 'Estimated fallback response without provider metadata.',
      // intentionally no usageMetadata
    });

    const resWithoutMeta = await provider67.generateResponse({
      model: 'gemini-3.8-flash',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Without metadata' }],
      purpose: 'chat',
      messageId: 'msg-nometa-7',
    });

    assert.equal(resWithoutMeta.tokensUsed?.usageStatus, 'ESTIMATED');
    assert.equal(resWithoutMeta.tokensUsed?.isEstimated, true);
    assert.equal(resWithoutMeta.tokensUsed?.estimationMethod, 'chars_div_4');

    const summaryAfter7 = UsageTracker.getSummary();
    assert.equal(
      summaryAfter7.verified.totalTokens,
      165,
      'ESTIMATED response MUST NEVER be added to verified token totals!'
    );
    assert.equal(summaryAfter7.verified.requests, 1);
    assert.equal(summaryAfter7.estimated.requests, 1);
    assert.ok(summaryAfter7.estimated.totalTokens > 0);
    assert.equal(summaryAfter7.estimated.method, 'chars_div_4');
    console.log(
      `  PASS -> Verified=${summaryAfter7.verified.totalTokens} stayed isolated from Estimated=${summaryAfter7.estimated.totalTokens} (${summaryAfter7.estimated.method}).`
    );
    report['6. Response WITH usageMetadata'] = 'PASS';
    report['7. Response WITHOUT usageMetadata'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 8: Standalone LocalGeminiService mode (fetch-backed browser/APK path)
    // ------------------------------------------------------------------------
    console.log('[Test 8] Standalone LocalGeminiService mode...');
    LocalUsageTracker.reset();

    let localScenario: 'verified' | 'estimated' | 'fail_429' | 'failover' = 'verified';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (localScenario === 'verified') {
        return makeSseResponse([
          {
            candidates: [{ content: { parts: [{ text: 'Hello from standalone Gemini!' }] } }],
            usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 25, totalTokenCount: 325 },
          },
        ]);
      }

      if (localScenario === 'estimated') {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Local response without usage metadata.' }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (localScenario === 'fail_429') {
        return new Response(
          JSON.stringify({
            error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // failover: primary model fails 503, backup model succeeds with usageMetadata
      if (url.includes('models/gemini-3.8-flash:')) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: 'Model overloaded', status: 'UNAVAILABLE' } }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return makeSseResponse([
        {
          candidates: [{ content: { parts: [{ text: 'Standalone backup recovered.' }] } }],
          usageMetadata: { promptTokenCount: 210, candidatesTokenCount: 18, totalTokenCount: 228 },
        },
      ]);
    }) as typeof fetch;

    // 8a. Stream with usageMetadata -> VERIFIED
    localScenario = 'verified';
    const localStreamRes = await LocalGeminiService.sendMessageStream({
      messageId: 'local-msg-1',
      message: 'Hi locally',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
    });
    assert.equal(localStreamRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(localStreamRes.message.metadata?.tokens, 325);

    // 8b. Non-stream without usageMetadata -> ESTIMATED
    localScenario = 'estimated';
    const localEstRes = await LocalGeminiService.sendMessage({
      messageId: 'local-msg-2',
      message: 'No usage metadata test',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
    });
    assert.equal(localEstRes.message.metadata?.usageStatus, 'ESTIMATED');
    assert.equal(localEstRes.message.metadata?.tokensEstimated, true);

    // 8c. Fail 429 across fallbacks -> UNKNOWN (0 tokens)
    localScenario = 'fail_429';
    await assert.rejects(() =>
      LocalGeminiService.sendMessage({
        messageId: 'local-msg-3',
        message: 'Rate limit failure',
        textModel: 'gemini-3.8-flash',
        backupModel: 'gemini-3.8-flash-lite',
      })
    );

    // 8d. Primary 503 -> Backup 200 failover under same messageId
    localScenario = 'failover';
    const localFailoverRes = await LocalGeminiService.sendMessageStream({
      messageId: 'local-msg-4',
      message: 'Trigger local failover',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
      backupEnabled: true,
    });
    assert.equal(localFailoverRes.message.metadata?.model, 'gemini-3.8-flash-lite');
    assert.equal(localFailoverRes.message.metadata?.fallbackUsed, true);
    assert.equal(localFailoverRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(localFailoverRes.message.metadata?.tokens, 228);

    const localSummary = LocalGeminiService.getLocalUsageSummary();
    assert.equal(localSummary.source, 'local');
    assert.equal(localSummary.verified.totalTokens, 325 + 228, 'Local verified totals must only sum VERIFIED responses');
    assert.equal(localSummary.verified.requests, 2);
    assert.equal(localSummary.estimated.requests, 1);
    assert.ok(localSummary.estimated.totalTokens > 0);
    assert.ok(localSummary.unknown.requests >= 2, 'Failed local requests recorded as UNKNOWN');

    const localFailoverGroup = localSummary.messageGroups.find((g: any) => g.messageId === 'local-msg-4');
    assert.ok(localFailoverGroup, 'Local failover group exists');
    assert.equal(localFailoverGroup.hasFailover, true);
    assert.equal(localFailoverGroup.verifiedTokens.total, 228);

    console.log(
      `  PASS -> Standalone local mode: Verified=${localSummary.verified.totalTokens}, Estimated=${localSummary.estimated.totalTokens}, Unknown=${localSummary.unknown.requests}, Failover calls=${localFailoverGroup.apiCallsCount}.`
    );
    report['8. Standalone LocalGeminiService'] = 'PASS';

    console.log('\n====================================================');
    console.log('TEST SUITE REPORT:');
    console.log('====================================================');
    for (const [name, status] of Object.entries(report)) {
      console.log(`${name.padEnd(40)}: ${status}`);
    }
    console.log('====================================================');
    console.log('RESULT: ALL 8 USAGE ACCOUNTING TESTS PASSED');
    console.log('====================================================');
  } finally {
    (GeminiTextAIProvider.prototype as any).syncClientFromConfig = originalSyncClient;
    globalThis.fetch = originalFetch;
    LocalConfigManager.clearOverrides();
    UsageTracker.resetForTesting();
    LocalUsageTracker.reset();
  }
}

runTests().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
