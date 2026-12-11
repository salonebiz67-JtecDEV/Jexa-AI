import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { LocalConfigManager } from '../../shared/config/local-config';
import { isNative } from '../utils/platform';
import { localChatDb } from './localChatDb';
import {
  PREDEFINED_VARIABLES,
  PredefinedVariableDefinition,
  PredefinedVariableKey,
  VariableStatusRecord,
  VariableVerificationStatus,
  getPredefinedVariableDef,
  isPredefinedVariableKey,
} from '../config/predefinedVariables';
import { SourceBackendService, normalizeSourceServerUrl } from './sourceBackend.service';

const KEY_PREFIX = 'jexa_env_var_';
const STATUS_DB_KEY = 'jexa_predefined_var_status_v1';

export type VariablesStorageMode = 'android_keystore' | 'web_local_storage' | 'memory_fallback';

export interface StoredVariable {
  name: string;
  value: string;
}

export interface PredefinedVariableEntry extends PredefinedVariableDefinition {
  value: string;
  configured: boolean;
  status: VariableVerificationStatus;
  lastTestedAt?: number;
  lastError?: string;
}

const variablesMap = new Map<PredefinedVariableKey, string>();
const statusMap = new Map<PredefinedVariableKey, VariableStatusRecord>();
const testingSet = new Set<PredefinedVariableKey>();
const listeners = new Set<() => void>();

let initialized = false;
let initPromise: Promise<void> | null = null;
let storageMode: VariablesStorageMode = isNative() ? 'android_keystore' : 'web_local_storage';
let sourceRegistered = false;
let backendSubscribed = false;

function notifyListeners(): void {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // Ignore subscriber UI errors
    }
  });
}

function ensureConfigSourceRegistered(): void {
  if (sourceRegistered) return;
  sourceRegistered = true;
  LocalConfigManager.registerSource({
    name: 'device-secure-storage',
    get(key: string): string | undefined {
      const clean = (key || '').trim();
      if (!isPredefinedVariableKey(clean)) return undefined;
      return variablesMap.get(clean);
    },
    async getAsync(key: string): Promise<string | undefined> {
      await initVariablesStorage();
      const clean = (key || '').trim();
      if (!isPredefinedVariableKey(clean)) return undefined;
      return variablesMap.get(clean);
    },
    listKeys(): string[] {
      return Array.from(variablesMap.keys()).sort((a, b) => a.localeCompare(b));
    },
  });
}

ensureConfigSourceRegistered();

async function persistStatusMap(): Promise<void> {
  const obj: Record<string, VariableStatusRecord> = {};
  for (const [k, rec] of statusMap.entries()) {
    obj[k] = rec;
  }
  try {
    await localChatDb.setSetting(STATUS_DB_KEY, obj);
  } catch {
    // Ignore status persistence errors
  }
}

function ensureBackendStatusSync(): void {
  if (backendSubscribed) return;
  backendSubscribed = true;
  SourceBackendService.subscribe((status) => {
    const currentUrl = (variablesMap.get('JEXA_SOURCE_SERVER_URL') || '').trim();
    if (!currentUrl) {
      statusMap.set('JEXA_SOURCE_SERVER_URL', { status: 'not_configured' });
      void persistStatusMap();
      notifyListeners();
      return;
    }
    if (status.state === 'connected' || status.state === 'unavailable' || status.state === 'error') {
      statusMap.set('JEXA_SOURCE_SERVER_URL', {
        status: status.state,
        lastTestedAt: status.lastCheckedAt || Date.now(),
        lastError: status.lastError,
      });
      void persistStatusMap();
      notifyListeners();
    }
  });
}

ensureBackendStatusSync();

export function getVariablesStorageMode(): VariablesStorageMode {
  return storageMode;
}

export async function initVariablesStorage(): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    ensureConfigSourceRegistered();
    ensureBackendStatusSync();
    try {
      await SecureStorage.setKeyPrefix(KEY_PREFIX);
      const keys = await SecureStorage.keys();
      for (const rawKey of keys) {
        const cleanKey = (rawKey || '').trim();
        if (!isPredefinedVariableKey(cleanKey)) continue;
        const val = await SecureStorage.getItem(cleanKey);
        if (typeof val === 'string' && val.trim().length > 0) {
          variablesMap.set(cleanKey, val.trim());
        }
      }
      storageMode = isNative() ? 'android_keystore' : 'web_local_storage';
    } catch {
      // Fallback to in-memory map if browser restricts storage (never log values)
      storageMode = 'memory_fallback';
    }

    try {
      const savedStatuses = await localChatDb.getSetting<Record<string, VariableStatusRecord>>(
        STATUS_DB_KEY
      );
      if (savedStatuses && typeof savedStatuses === 'object') {
        for (const [k, rec] of Object.entries(savedStatuses)) {
          if (isPredefinedVariableKey(k) && rec && typeof rec.status === 'string') {
            statusMap.set(k, rec);
          }
        }
      }
    } catch {
      // Ignore status read errors
    }

    // Reconcile status with actual presence of values
    for (const def of PREDEFINED_VARIABLES) {
      const hasVal = Boolean(variablesMap.get(def.key)?.trim());
      if (!hasVal) {
        statusMap.set(def.key, { status: 'not_configured' });
      } else if (!statusMap.has(def.key) || statusMap.get(def.key)?.status === 'not_configured') {
        statusMap.set(def.key, { status: 'saved' });
      }
    }

    initialized = true;
    notifyListeners();
  })();

  return initPromise;
}

export function getPredefinedVariableEntries(): PredefinedVariableEntry[] {
  return PREDEFINED_VARIABLES.map((def) => {
    const value = variablesMap.get(def.key) || '';
    const configured = value.trim().length > 0;
    const isTesting = testingSet.has(def.key);
    const rec = statusMap.get(def.key);
    const status: VariableVerificationStatus = !configured
      ? 'not_configured'
      : isTesting
      ? 'testing'
      : rec?.status || 'saved';

    return {
      ...def,
      value,
      configured,
      status,
      lastTestedAt: rec?.lastTestedAt,
      lastError: rec?.lastError,
    };
  });
}

export function listVariables(): StoredVariable[] {
  return Array.from(variablesMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));
}

export function getVariable(name: string): string | undefined {
  const cleanName = (name || '').trim();
  if (!isPredefinedVariableKey(cleanName)) return undefined;
  return variablesMap.get(cleanName);
}

export function hasVariable(name: string): boolean {
  const cleanName = (name || '').trim();
  if (!isPredefinedVariableKey(cleanName)) return false;
  return Boolean(variablesMap.get(cleanName)?.trim());
}

export async function savePredefinedVariableValue(
  key: PredefinedVariableKey,
  rawValue: string
): Promise<void> {
  await initVariablesStorage();
  if (!isPredefinedVariableKey(key)) {
    throw new Error(`Unsupported variable: ${key}`);
  }
  const def = getPredefinedVariableDef(key);
  let cleanValue = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!cleanValue) {
    throw new Error(
      def.kind === 'url'
        ? 'Paste a valid server URL before saving.'
        : 'Paste a non-empty API key value before saving.'
    );
  }

  if (def.kind === 'url') {
    const check = normalizeSourceServerUrl(cleanValue);
    if (!check.valid) {
      throw new Error(check.error);
    }
    cleanValue = check.url;
  }

  variablesMap.set(key, cleanValue);
  statusMap.set(key, { status: 'saved' });

  try {
    await SecureStorage.setKeyPrefix(KEY_PREFIX);
    await SecureStorage.setItem(key, cleanValue);
  } catch {
    storageMode = 'memory_fallback';
  }

  if (key === 'JEXA_SOURCE_SERVER_URL') {
    SourceBackendService.invalidateCache();
    statusMap.set(key, { status: 'saved' });
  }

  await persistStatusMap();
  notifyListeners();
}

export async function deletePredefinedVariableValue(key: PredefinedVariableKey): Promise<void> {
  await initVariablesStorage();
  if (!isPredefinedVariableKey(key)) return;

  variablesMap.delete(key);
  testingSet.delete(key);
  statusMap.set(key, { status: 'not_configured' });

  try {
    await SecureStorage.setKeyPrefix(KEY_PREFIX);
    await SecureStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }

  if (key === 'JEXA_SOURCE_SERVER_URL') {
    SourceBackendService.invalidateCache();
  }

  await persistStatusMap();
  notifyListeners();
}

export async function testPredefinedVariable(key: PredefinedVariableKey): Promise<{
  valid: boolean;
  status: VariableVerificationStatus;
  message: string;
}> {
  await initVariablesStorage();
  const value = (variablesMap.get(key) || '').trim();
  if (!value) {
    statusMap.set(key, { status: 'not_configured' });
    await persistStatusMap();
    notifyListeners();
    return {
      valid: false,
      status: 'not_configured',
      message: `${key} is not configured.`,
    };
  }

  testingSet.add(key);
  notifyListeners();

  if (key === 'JEXA_SOURCE_SERVER_URL') {
    try {
      const health = await SourceBackendService.checkHealth(true);
      const mappedStatus: Exclude<VariableVerificationStatus, 'testing'> =
        health.state === 'connected'
          ? 'connected'
          : health.state === 'unavailable'
          ? 'unavailable'
          : 'error';
      const msg =
        health.state === 'connected'
          ? `Connected to ${health.repository || 'repository'} (${health.branch || 'main'}) in ${health.latencyMs ?? 0}ms.`
          : health.lastError || 'Jexa Source Server is unavailable.';

      statusMap.set(key, {
        status: mappedStatus,
        lastTestedAt: Date.now(),
        lastError: health.state === 'connected' ? undefined : msg,
      });
      return {
        valid: health.state === 'connected',
        status: mappedStatus,
        message: msg,
      };
    } finally {
      testingSet.delete(key);
      await persistStatusMap();
      notifyListeners();
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    if (key === 'GEMINI_API_KEY') {
      const res = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        {
          method: 'GET',
          headers: {
            'x-goog-api-key': value,
          },
          signal: controller.signal,
        }
      );

      let errMsg = '';
      if (!res.ok) {
        try {
          const data = await res.json();
          errMsg = data?.error?.message || '';
        } catch {
          errMsg = '';
        }
        const cleanErr =
          res.status === 400 || res.status === 401 || res.status === 403
            ? errMsg || 'Invalid or unauthorized Gemini API key.'
            : errMsg || `Gemini returned HTTP ${res.status}.`;
        statusMap.set(key, {
          status: 'invalid',
          lastTestedAt: Date.now(),
          lastError: cleanErr,
        });
        return { valid: false, status: 'invalid', message: cleanErr };
      }

      statusMap.set(key, {
        status: 'verified',
        lastTestedAt: Date.now(),
      });
      return {
        valid: true,
        status: 'verified',
        message: 'Gemini API key verified.',
      };
    }

    if (key === 'TAVILY_API_KEY') {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          api_key: value,
          query: 'hello world',
          search_depth: 'basic',
          max_results: 1,
          include_answer: false,
          include_raw_content: false,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let errMsg = '';
        try {
          const data = await res.json();
          errMsg = data?.detail?.error || data?.error || data?.message || '';
        } catch {
          errMsg = '';
        }
        const cleanErr =
          res.status === 401 || res.status === 403
            ? errMsg || 'Invalid or unauthorized Tavily API key.'
            : res.status === 429
            ? 'Tavily rate limit or monthly quota reached.'
            : errMsg || `Tavily returned HTTP ${res.status}.`;
        statusMap.set(key, {
          status: 'invalid',
          lastTestedAt: Date.now(),
          lastError: cleanErr,
        });
        return { valid: false, status: 'invalid', message: cleanErr };
      }

      statusMap.set(key, {
        status: 'verified',
        lastTestedAt: Date.now(),
      });
      return {
        valid: true,
        status: 'verified',
        message: 'Tavily Search API key verified.',
      };
    }

    return {
      valid: false,
      status: 'invalid',
      message: `Validation is not supported for ${key}.`,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError';
    const message = isAbort
      ? 'Validation request timed out after 12 seconds.'
      : key === 'TAVILY_API_KEY'
      ? 'Could not reach api.tavily.com from browser (check network or CORS restrictions).'
      : 'Network error reaching provider validation endpoint.';
    statusMap.set(key, {
      status: 'invalid',
      lastTestedAt: Date.now(),
      lastError: message,
    });
    return { valid: false, status: 'invalid', message };
  } finally {
    clearTimeout(timeout);
    testingSet.delete(key);
    await persistStatusMap();
    notifyListeners();
  }
}

export function subscribeVariables(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
