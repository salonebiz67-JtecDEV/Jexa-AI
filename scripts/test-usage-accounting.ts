import assert from 'node:assert/strict';
import { LocalConfigManager } from '../shared/config/local-config';
import { LocalGeminiService } from '../src/services/localGemini.service';
import { LocalUsageTracker } from '../src/services/localUsageTracker';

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
  console.log('JEXA SERVERLESS TOKEN USAGE & ACCOUNTING TEST SUITE');
  console.log('====================================================\n');

  const originalFetch = globalThis.fetch;
  const report: Record<string, 'PASS' | 'FAIL'> = {};

  try {
    LocalConfigManager.setOverride('GEMINI_API_KEY', 'test-dummy-gemini-key');
    LocalConfigManager.setOverride('TEXT_AI_MODEL', 'gemini-3.8-flash');
    LocalConfigManager.setOverride('BACKUP_AI_MODEL', 'gemini-3.8-flash-lite');

    // ------------------------------------------------------------------------
    // TEST 1: Simple "Hi" message (VERIFIED usageMetadata)
    // ------------------------------------------------------------------------
    console.log('[Test 1] Simple "Hi" message...');
    LocalUsageTracker.reset();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Hey! Good to hear from you.' }] } }],
          usageMetadata: {
            promptTokenCount: 412,
            candidatesTokenCount: 9,
            totalTokenCount: 421,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const hiMsgId = 'msg-test-hi-001';
    const hiRes = await LocalGeminiService.sendMessage({
      conversationId: 'conv-hi-1',
      messageId: hiMsgId,
      message: 'Hi',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
    });

    const summary1 = LocalUsageTracker.getSummary();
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
    // TEST 2: Long conversation (20 history turns) via streaming
    // ------------------------------------------------------------------------
    console.log('[Test 2] Long conversation (20 history turns)...');
    LocalUsageTracker.reset();
    let capturedContentsCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      capturedContentsCount = Array.isArray(body.contents) ? body.contents.length : 0;
      return makeSseResponse([
        {
          candidates: [{ content: { parts: [{ text: 'Based on our earlier points, here is the next step.' }] } }],
          usageMetadata: {
            promptTokenCount: 2850,
            candidatesTokenCount: 64,
            totalTokenCount: 2914,
          },
        },
      ]);
    }) as typeof fetch;

    const longHistory = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i + 1}: discussing project Milestone ${Math.floor(i / 2) + 1} architecture details.`,
    }));

    const longMsgId = 'msg-test-long-002';
    const longRes = await LocalGeminiService.sendMessageStream({
      conversationId: 'conv-long-2',
      messageId: longMsgId,
      message: 'Summarize the key decisions we made so far.',
      history: longHistory,
      textModel: 'gemini-3.8-flash',
    });

    const summary2 = LocalUsageTracker.getSummary();
    assert.ok(capturedContentsCount >= 2, 'Expected history turns forwarded cleanly');
    assert.equal(longRes.message.metadata?.tokens, 2914);
    assert.equal(longRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(summary2.verified.totalTokens, 2914);
    assert.equal(summary2.verified.requests, 1);
    assert.equal(summary2.messageGroups[0].messageId, longMsgId);
    console.log(`  PASS -> Long conversation (${capturedContentsCount} turns sent) recorded 2,914 verified tokens accurately.`);
    report['2. Long conversation'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 3: Tool-calling request (multi-round + separate tool accounting)
    // ------------------------------------------------------------------------
    console.log('[Test 3] Tool-calling request (multi-round + separate tool accounting)...');
    LocalUsageTracker.reset();
    let roundIdx = 0;
    globalThis.fetch = (async () => {
      roundIdx++;
      if (roundIdx === 1) {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'The current UTC time was checked using system_time.' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 840,
            candidatesTokenCount: 30,
            totalTokenCount: 870,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const toolMsgId = 'msg-test-tool-003';
    const toolRes = await LocalGeminiService.sendMessage({
      conversationId: 'conv-tool-3',
      messageId: toolMsgId,
      message: 'What is the current UTC time? Check with your system_time tool.',
      textModel: 'gemini-3.8-flash',
    });

    const summary3 = LocalUsageTracker.getSummary();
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
    // TEST 4: Failed API requests (without usageMetadata -> UNKNOWN vs with -> preserved)
    // ------------------------------------------------------------------------
    console.log('[Test 4] Failed API request (UNKNOWN vs failed with provider usage)...');
    LocalUsageTracker.reset();

    // 4a: 400 Bad Request without usageMetadata
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 400, message: 'Invalid argument in request payload', status: 'INVALID_ARGUMENT' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        LocalGeminiService.sendMessage({
          messageId: 'msg-fail-4a',
          message: 'This fails with 400',
          textModel: 'gemini-3.8-flash',
          backupEnabled: false,
        }),
      (e: any) => (e.status ?? e.statusCode) === 400
    );

    let summary4 = LocalUsageTracker.getSummary();
    assert.equal(summary4.verified.totalTokens, 0, 'Failed call without usageMetadata must not add to verified tokens');
    assert.equal(summary4.estimated.totalTokens, 0, 'Failed call must not be fabricated as estimated usage');
    assert.equal(summary4.unknown.requests, 1);
    assert.equal(summary4.unknown.failedRequests, 1);
    assert.equal(summary4.failedCalls[0].statusLabel, 'UNKNOWN');
    assert.equal(summary4.failedCalls[0].totalTokens, 0);

    // 4b: 400 Request WITH provider-returned usageMetadata
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 400, message: 'SAFETY filter triggered during generation', status: 'INVALID_ARGUMENT' },
          usageMetadata: {
            promptTokenCount: 35,
            candidatesTokenCount: 0,
            totalTokenCount: 35,
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        LocalGeminiService.sendMessage({
          messageId: 'msg-fail-4b',
          message: 'Safety blocked',
          textModel: 'gemini-3.8-flash',
          backupEnabled: false,
        }),
      (e: any) => (e.status ?? e.statusCode) === 400
    );

    summary4 = LocalUsageTracker.getSummary();
    assert.equal(summary4.failedCalls.length, 2);
    assert.equal(summary4.failedCalls[0].statusLabel, 'VERIFIED');
    assert.equal(summary4.failedCalls[0].totalTokens, 35);
    assert.equal(summary4.verified.totalTokens, 35, 'Provider-supplied failure usage should be preserved');
    console.log('  PASS -> Failed without usage -> UNKNOWN (0 tok); failed WITH usageMetadata -> VERIFIED (35 tok).');
    report['4. Failed API request'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 5: Primary 503 -> Backup 200 failover under same messageId
    // ------------------------------------------------------------------------
    console.log('[Test 5] Primary failure -> Backup success failover...');
    LocalUsageTracker.reset();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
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

    const failoverMsgId = 'msg-failover-005';
    const failoverRes = await LocalGeminiService.sendMessageStream({
      messageId: failoverMsgId,
      message: 'Trigger local failover',
      textModel: 'gemini-3.8-flash',
      backupModel: 'gemini-3.8-flash-lite',
      backupEnabled: true,
    });

    const summary5 = LocalUsageTracker.getSummary();
    assert.equal(failoverRes.message.metadata?.model, 'gemini-3.8-flash-lite');
    assert.equal(failoverRes.message.metadata?.fallbackUsed, true);
    assert.equal(failoverRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(failoverRes.message.metadata?.tokens, 228);
    assert.ok(summary5.overall.requests >= 2, 'Primary failed attempt and backup attempt recorded separately');
    assert.equal(summary5.verified.totalTokens, 228, 'Only backup verified tokens counted in verified total');
    assert.equal(summary5.estimated.totalTokens, 0);

    const grp5 = summary5.messageGroups.find((g) => g.messageId === failoverMsgId);
    assert.ok(grp5, 'Failover message group exists');
    assert.equal(grp5!.hasFailover, true);
    assert.equal(grp5!.verifiedTokens.total, 228);
    assert.ok(grp5!.modelsUsed.includes('gemini-3.8-flash'));
    assert.ok(grp5!.modelsUsed.includes('gemini-3.8-flash-lite'));
    const backupCall = grp5!.calls.find((c: any) => c.model === 'gemini-3.8-flash-lite' && c.status === 'ok');
    assert.ok(backupCall);
    assert.equal(backupCall!.isFailover, true);
    assert.equal(backupCall!.failoverFromModel, 'gemini-3.8-flash');
    console.log(`  PASS -> Failover recorded ${grp5!.apiCallsCount} API calls under ${failoverMsgId}.`);
    report['5. Primary fail -> Backup failover'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 6 & 7: Response WITH usageMetadata vs WITHOUT usageMetadata (ESTIMATED isolation)
    // ------------------------------------------------------------------------
    console.log('[Test 6 & 7] Response WITH usageMetadata vs WITHOUT usageMetadata...');
    LocalUsageTracker.reset();

    // With metadata
    globalThis.fetch = (async () =>
      makeSseResponse([
        {
          candidates: [{ content: { parts: [{ text: 'Verified usage response.' }] } }],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45, totalTokenCount: 165 },
        },
      ])) as typeof fetch;

    const withMetaRes = await LocalGeminiService.sendMessageStream({
      messageId: 'msg-meta-6',
      message: 'With metadata',
      textModel: 'gemini-3.8-flash',
    });
    assert.equal(withMetaRes.message.metadata?.usageStatus, 'VERIFIED');
    assert.equal(withMetaRes.message.metadata?.tokensEstimated, false);
    assert.equal(withMetaRes.message.metadata?.tokens, 165);

    // Without metadata -> ESTIMATED
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Local response without usage metadata.' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const noMetaRes = await LocalGeminiService.sendMessage({
      messageId: 'msg-nometa-7',
      message: 'No usage metadata test',
      textModel: 'gemini-3.8-flash',
    });
    assert.equal(noMetaRes.message.metadata?.usageStatus, 'ESTIMATED');
    assert.equal(noMetaRes.message.metadata?.tokensEstimated, true);

    const summary67 = LocalUsageTracker.getSummary();
    assert.equal(summary67.source, 'local');
    assert.equal(summary67.verified.totalTokens, 165, 'ESTIMATED MUST NEVER be added to verified token totals');
    assert.equal(summary67.verified.requests, 1);
    assert.equal(summary67.estimated.requests, 1);
    assert.ok(summary67.estimated.totalTokens > 0);
    assert.equal(summary67.estimated.method, 'chars_div_4');
    console.log(
      `  PASS -> Verified=${summary67.verified.totalTokens} stayed isolated from Estimated=${summary67.estimated.totalTokens} (${summary67.estimated.method}).`
    );
    report['6. Response WITH usageMetadata'] = 'PASS';
    report['7. Response WITHOUT usageMetadata'] = 'PASS';

    // ------------------------------------------------------------------------
    // TEST 8: Rate limit 429 across models -> UNKNOWN (0 tokens)
    // ------------------------------------------------------------------------
    console.log('[Test 8] 429 rate-limit failure tracking...');
    LocalUsageTracker.reset();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' },
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(() =>
      LocalGeminiService.sendMessage({
        messageId: 'msg-rl-8',
        message: 'Rate limit failure',
        textModel: 'gemini-3.8-flash',
        backupModel: 'gemini-3.8-flash-lite',
        backupEnabled: true,
      })
    );

    const summary8 = LocalUsageTracker.getSummary();
    assert.equal(summary8.verified.totalTokens, 0);
    assert.equal(summary8.estimated.totalTokens, 0);
    assert.ok(summary8.unknown.requests >= 2, 'Primary + backup 429 attempts recorded as UNKNOWN');
    report['8. Rate-limit 429 UNKNOWN tracking'] = 'PASS';

    console.log('\n====================================================');
    console.log('TEST SUITE REPORT:');
    console.log('====================================================');
    for (const [name, status] of Object.entries(report)) {
      console.log(`${name.padEnd(40)}: ${status}`);
    }
    console.log('====================================================');
    console.log('RESULT: ALL 8 SERVERLESS USAGE ACCOUNTING TESTS PASSED');
    console.log('====================================================');
  } finally {
    globalThis.fetch = originalFetch;
    LocalConfigManager.clearOverrides();
    LocalUsageTracker.reset();
  }
}

runTests().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
