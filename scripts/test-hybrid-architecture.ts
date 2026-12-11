import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadBackendConfig } from '../backend/src/config';
import { startSourceServer, type SourceServerInstance } from '../backend/src/server';
import { LocalConfigManager } from '../shared/config/local-config';
import { saveModelSelection } from '../shared/config/model-selection';
import { PREDEFINED_VARIABLES, isPredefinedVariableKey } from '../src/config/predefinedVariables';
import {
  deletePredefinedVariableValue,
  getPredefinedVariableEntries,
  initVariablesStorage,
  savePredefinedVariableValue,
  testPredefinedVariable,
} from '../src/services/variablesStorage';
import { SourceBackendService } from '../src/services/sourceBackend.service';
import { ClientToolsService } from '../src/services/clientTools.service';
import { LocalGeminiService } from '../src/services/localGemini.service';

// Polyfill minimal browser storage for Node-based integration checks
const memStorage = new Map<string, string>();
(globalThis as any).window = (globalThis as any).window || {};
(globalThis as any).localStorage = {
  getItem: (k: string) => (memStorage.has(k) ? memStorage.get(k)! : null),
  setItem: (k: string, v: string) => memStorage.set(k, String(v)),
  removeItem: (k: string) => memStorage.delete(k),
  clear: () => memStorage.clear(),
  key: (idx: number) => Array.from(memStorage.keys())[idx] ?? null,
  get length() {
    return memStorage.size;
  },
};
(globalThis as any).window.localStorage = (globalThis as any).localStorage;

async function runTests() {
  const originalFetch = globalThis.fetch;
  const geminiCalls: Array<{ url: string; body: any }> = [];
  const tavilyCalls: Array<{ url: string; body: any }> = [];
  let ghTreeCalls = 0;

  // Mock external Gemini/Tavily/GitHub HTTP calls while passing real localhost backend traffic through!
  globalThis.fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input?.url || String(input);

    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
      return originalFetch(input, init);
    }

    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      geminiCalls.push({ url, body: parsedBody });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Direct Gemini reply without needing source backend.' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 24,
            candidatesTokenCount: 11,
            totalTokenCount: 35,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://api.tavily.com/search')) {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      tavilyCalls.push({ url, body: parsedBody });
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'TypeScript Release Notes',
              url: 'https://www.typescriptlang.org/docs/',
              content: 'Official TypeScript handbook and release notes.',
              score: 0.98,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.github.com/repos/johney/jexa-ai/git/trees/')) {
      ghTreeCalls++;
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'src', type: 'tree', size: 0 },
            { path: 'src/app.ts', type: 'blob', size: 120 },
            { path: '.env', type: 'blob', size: 42 },
            { path: '.git/config', type: 'blob', size: 90 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.github.com/repos/johney/jexa-ai/contents/src/app.ts')) {
      const sample = 'export function helloHybrid() {\n  return "ok";\n}\n';
      return new Response(
        JSON.stringify({
          type: 'file',
          size: Buffer.byteLength(sample),
          encoding: 'base64',
          content: Buffer.from(sample).toString('base64'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected external fetch in test: ${url}`);
  }) as any;

  let serverA: SourceServerInstance | null = null;
  let serverB: SourceServerInstance | null = null;
  let ghServer: SourceServerInstance | null = null;

  try {
    await initVariablesStorage();
    await savePredefinedVariableValue('GEMINI_API_KEY', 'AIzaTestHybridKey1234567890');
    await savePredefinedVariableValue('TAVILY_API_KEY', 'tvly-test-hybrid-key-12345');
    saveModelSelection({
      primaryChatModel: 'gemini-3.7-flash',
      backupChatModel: '',
      backupEnabled: false,
      voiceTtsModel: 'gemini-3.8-flash-lite-tts',
      liveVoiceModel: 'gemini-3.8-live',
      voicePersona: 'aura',
    });

    // -----------------------------------------------------------------------
    // TEST 1: Predefined variable registry & backend-offline Gemini + Web Search
    // -----------------------------------------------------------------------
    const varDef = PREDEFINED_VARIABLES.find((v) => v.key === 'JEXA_SOURCE_SERVER_URL');
    assert.ok(varDef, 'JEXA_SOURCE_SERVER_URL must exist in PREDEFINED_VARIABLES');
    assert.equal(varDef?.friendlyName, 'Jexa Source Server');
    assert.equal(varDef?.kind, 'url');
    assert.equal(isPredefinedVariableKey('JEXA_SOURCE_SERVER_URL'), true);

    await deletePredefinedVariableValue('JEXA_SOURCE_SERVER_URL');

    const chatRes = await LocalGeminiService.sendMessage({
      conversationId: 'conv-hybrid-offline',
      message: 'What is 2+2? Answer briefly.',
    });
    assert.equal(chatRes.message.role, 'assistant');
    assert.ok(chatRes.message.content.includes('Direct Gemini reply'));
    assert.equal(geminiCalls.length, 1, 'Gemini chat must run directly on frontend without backend');

    // Web search must work directly via Tavily even while backend is offline/unconfigured
    assert.equal(await ClientToolsService.isToolEnabledAndAvailable('web_search'), true);
    const wsRes = await ClientToolsService.executeTool('web_search', { query: 'TypeScript 5' });
    assert.equal(wsRes.success, true);
    assert.equal(tavilyCalls.length, 1, 'Web search must execute directly against Tavily');

    // Source tools must honestly report unavailable while unconfigured
    const toolsOffline = await ClientToolsService.getToolsStatus();
    for (const toolName of ['list_source_files', 'read_source_file', 'search_code']) {
      const item = toolsOffline.tools.find((t) => t.name === toolName);
      assert.ok(item, `${toolName} must be registered`);
      assert.equal(item?.available, false, `${toolName} must report unavailable when unconfigured`);
      assert.equal(item?.enabled, false, `${toolName} must not appear active when unavailable`);
    }
    const declsOffline = await ClientToolsService.getEnabledGeminiDeclarations();
    assert.equal(declsOffline.toolNames.includes('list_source_files'), false);
    assert.equal(declsOffline.toolNames.includes('read_source_file'), false);
    assert.equal(declsOffline.toolNames.includes('search_code'), false);
    console.log('[1] Gemini chat + Tavily web search work offline & code tools report unavailable: PASS');

    // -----------------------------------------------------------------------
    // TEST 2: Real local source server security, endpoints & tool execution
    // -----------------------------------------------------------------------
    const secretToken = 'ghp_SUPER_SECRET_TOKEN_SHOULD_NEVER_LEAK_999999';
    const workspaceRoot = path.resolve('.');
    const cfgA = loadBackendConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      SOURCE_ACCESS_MODE: 'local',
      LOCAL_REPO_ROOT: workspaceRoot,
      GITHUB_TOKEN: secretToken,
      CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      ALLOW_CAPACITOR_ORIGINS: 'true',
      RATE_LIMIT_MAX_REQUESTS: '30',
      RATE_LIMIT_WINDOW_MS: '60000',
    });
    assert.ok(cfgA.corsAllowedOrigins.includes('capacitor://localhost'));
    assert.ok(cfgA.corsAllowedOrigins.includes('https://localhost'));

    serverA = await startSourceServer(cfgA);
    const urlA = `http://127.0.0.1:${serverA.port}`;

    // Security checks on Server A
    const disallowedCorsRes = await originalFetch(`${urlA}/api/source/info`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(disallowedCorsRes.status, 403, 'Untrusted origin must be blocked by CORS allowlist');

    const postRes = await originalFetch(`${urlA}/api/source/file?path=package.json`, {
      method: 'POST',
    });
    assert.equal(postRes.status, 405, 'Write HTTP methods must be rejected (read-only server)');

    for (const badPath of ['../etc/passwd', '.env', '.env.local', '.git/config', 'node_modules/vite/package.json']) {
      const badRes = await originalFetch(`${urlA}/api/source/file?path=${encodeURIComponent(badPath)}`);
      assert.equal(badRes.status, 400, `Blocked/traversal path "${badPath}" must be rejected`);
      const badText = await badRes.text();
      assert.equal(badText.includes(workspaceRoot), false, 'Responses must not expose OS absolute paths');
      assert.equal(badText.includes(secretToken), false, 'Responses must not expose server secrets');
    }

    // Configure Variables URL dynamically (with trailing slash to test normalization)
    await savePredefinedVariableValue('JEXA_SOURCE_SERVER_URL', `${urlA}/`);
    assert.equal(LocalConfigManager.get('JEXA_SOURCE_SERVER_URL'), urlA);

    const varTestConnected = await testPredefinedVariable('JEXA_SOURCE_SERVER_URL');
    assert.equal(varTestConnected.valid, true);
    assert.equal(varTestConnected.status, 'connected');
    const varEntryConnected = getPredefinedVariableEntries().find((e) => e.key === 'JEXA_SOURCE_SERVER_URL');
    assert.equal(varEntryConnected?.status, 'connected');

    // Tools now show available & active
    const toolsConnected = await ClientToolsService.getToolsStatus();
    for (const toolName of ['list_source_files', 'read_source_file', 'search_code']) {
      const item = toolsConnected.tools.find((t) => t.name === toolName);
      assert.equal(item?.available, true, `${toolName} must be available when backend connected`);
      assert.equal(item?.enabled, true, `${toolName} must be active when backend connected`);
    }
    const declsConnected = await ClientToolsService.getEnabledGeminiDeclarations();
    assert.ok(declsConnected.toolNames.includes('list_source_files'));
    assert.ok(declsConnected.toolNames.includes('read_source_file'));
    assert.ok(declsConnected.toolNames.includes('search_code'));

    // Execute all 3 code tools through ClientToolsService
    const listExec = await ClientToolsService.executeTool('list_source_files', { path: 'src', depth: 2, limit: 20 });
    assert.equal(listExec.success, true);
    assert.ok(Array.isArray(listExec.data?.files) && listExec.data.files.length > 0);
    assert.equal(
      JSON.stringify(listExec.data).includes('.env'),
      false,
      'Tree listing must never include .env files'
    );

    const readExec = await ClientToolsService.executeTool('read_source_file', {
      path: 'src/config/predefinedVariables.ts',
      startLine: 1,
      endLine: 30,
    });
    assert.equal(readExec.success, true);
    assert.ok(String(readExec.data?.content).includes('JEXA_SOURCE_SERVER_URL'));

    const searchExec = await ClientToolsService.executeTool('search_code', {
      query: 'Jexa Source Server',
      path: 'src/config',
      limit: 10,
    });
    assert.equal(searchExec.success, true);
    assert.ok(searchExec.data?.totalMatches >= 1);

    const testListTool = await ClientToolsService.testTool('list_source_files');
    const testReadTool = await ClientToolsService.testTool('read_source_file');
    const testSearchTool = await ClientToolsService.testTool('search_code');
    assert.equal(testListTool.success, true);
    assert.equal(testReadTool.success, true);
    assert.equal(testSearchTool.success, true);
    console.log('[2] Read-only source backend security, endpoints & all 3 code tools verified: PASS');

    // -----------------------------------------------------------------------
    // TEST 3: Disconnect backend -> code tools turn Unavailable; chat/search keep working
    // -----------------------------------------------------------------------
    await serverA.close();
    serverA = null;
    SourceBackendService.invalidateCache();

    const varTestOffline = await testPredefinedVariable('JEXA_SOURCE_SERVER_URL');
    assert.equal(varTestOffline.valid, false);
    assert.equal(varTestOffline.status, 'unavailable');

    const toolsAfterStop = await ClientToolsService.getToolsStatus();
    for (const toolName of ['list_source_files', 'read_source_file', 'search_code']) {
      const item = toolsAfterStop.tools.find((t) => t.name === toolName);
      assert.equal(item?.available, false, `${toolName} must report unavailable after backend stops`);
      assert.equal(item?.enabled, false);
      assert.ok(item?.unavailableReason);
    }

    const failedTestTool = await ClientToolsService.testTool('search_code');
    assert.equal(failedTestTool.success, false);

    // Core Gemini chat + Tavily web search MUST keep working when configured backend URL is offline!
    const chatResOfflineBackend = await LocalGeminiService.sendMessage({
      conversationId: 'conv-hybrid-down-backend',
      message: 'Tell me about clean code practices briefly.',
    });
    assert.ok(chatResOfflineBackend.message.content.includes('Direct Gemini reply'));
    const wsStillWorks = await ClientToolsService.executeTool('web_search', { query: 'Vite PWA' });
    assert.equal(wsStillWorks.success, true);
    console.log('[3] Backend offline -> code tools Unavailable while Gemini chat & web search continue: PASS');

    // -----------------------------------------------------------------------
    // TEST 4: Dynamic URL switch (Server B) & GitHub REST API mode
    // -----------------------------------------------------------------------
    serverB = await startSourceServer(
      loadBackendConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        NODE_ENV: 'development',
        SOURCE_ACCESS_MODE: 'local',
        LOCAL_REPO_ROOT: workspaceRoot,
      })
    );
    const urlB = `http://127.0.0.1:${serverB.port}`;
    await savePredefinedVariableValue('JEXA_SOURCE_SERVER_URL', urlB);
    const switchRes = await testPredefinedVariable('JEXA_SOURCE_SERVER_URL');
    assert.equal(switchRes.valid, true);
    assert.equal(switchRes.status, 'connected');
    const infoFromB = await ClientToolsService.executeTool('system_check', {});
    assert.equal(infoFromB.data?.sourceBackend?.state, 'connected');

    // Test GitHub API mode & sensitive entry filtering
    ghServer = await startSourceServer(
      loadBackendConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        NODE_ENV: 'production',
        SOURCE_ACCESS_MODE: 'github',
        GITHUB_OWNER: 'johney',
        GITHUB_REPO: 'jexa-ai',
        GITHUB_BRANCH: 'main',
        GITHUB_TOKEN: secretToken,
        CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
        RATE_LIMIT_MAX_REQUESTS: '5',
        RATE_LIMIT_WINDOW_MS: '60000',
      })
    );
    const ghUrl = `http://127.0.0.1:${ghServer.port}`;
    await savePredefinedVariableValue('JEXA_SOURCE_SERVER_URL', ghUrl);
    const ghTree = await ClientToolsService.executeTool('list_source_files', { depth: 3 });
    assert.equal(ghTree.success, true);
    assert.equal(ghTree.data?.mode, 'github');
    assert.equal(ghTree.data?.files?.length, 1);
    assert.equal(ghTree.data?.files?.[0]?.path, 'src/app.ts');
    assert.ok(ghTreeCalls >= 1);

    const ghFile = await ClientToolsService.executeTool('read_source_file', { path: 'src/app.ts' });
    assert.equal(ghFile.success, true);
    assert.ok(String(ghFile.data?.content).includes('helloHybrid'));

    // Rate limit enforcement check (6th request exceeds RATE_LIMIT_MAX_REQUESTS=5)
    for (let i = 0; i < 4; i++) {
      await originalFetch(`${ghUrl}/api/source/info`);
    }
    const rateLimitedRes = await originalFetch(`${ghUrl}/api/source/info`);
    assert.equal(rateLimitedRes.status, 429, 'Sliding-window rate limiter must return HTTP 429');
    console.log('[4] Dynamic URL switching, GitHub API mode & rate limiting verified: PASS');

    // -----------------------------------------------------------------------
    // TEST 5: Zero secret leaks into frontend & independent backend compilation
    // -----------------------------------------------------------------------
    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
    assert.equal(/^VITE_.*(TOKEN|KEY|SECRET|BACKEND_URL)/m.test(envExample), false);
    const viteConfig = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
    assert.equal(/GITHUB_TOKEN|GEMINI_API_KEY|TAVILY_API_KEY/.test(viteConfig), false);

    // Check health response never includes GITHUB_TOKEN or local filesystem paths
    const healthPayload = await (await originalFetch(`${ghUrl}/health`)).text();
    assert.equal(healthPayload.includes(secretToken), false);
    assert.equal(healthPayload.includes('githubToken'), false);

    // Verify backend TypeScript build compiles cleanly
    execFileSync(path.resolve('node_modules/.bin/tsc'), ['-p', path.resolve('backend/tsconfig.json')], {
      stdio: 'pipe',
    });
    assert.ok(fs.existsSync(path.resolve('backend/dist/server.js')));
    console.log('[5] Zero frontend secret leakage & independent backend build verified: PASS');
    console.log('====================================================');
    console.log('ALL HYBRID ARCHITECTURE TESTS PASSED');
  } finally {
    globalThis.fetch = originalFetch;
    if (serverA) await serverA.close().catch(() => {});
    if (serverB) await serverB.close().catch(() => {});
    if (ghServer) await ghServer.close().catch(() => {});
    await deletePredefinedVariableValue('JEXA_SOURCE_SERVER_URL').catch(() => {});
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
