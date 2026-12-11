import { ChatMessage, Conversation } from '../../shared/types/chat';
import { BrainProfile } from '../../shared/types/brain';

const DB_NAME = 'jexa_local_db';
const DB_VERSION = 3;
const CONVERSATIONS_STORE = 'conversations';
const MESSAGES_STORE = 'messages';
const AUDIO_CACHE_STORE = 'audio_cache';
const SETTINGS_KV_STORE = 'settings_kv';
const BRAIN_PROFILE_STORE = 'brain_profile';
const USAGE_LOGS_STORE = 'usage_logs';
const ERROR_LOGS_STORE = 'error_logs';
const WORKSPACE_STATE_STORE = 'workspace_state';

export interface CachedAudioEntry {
  cacheKey: string;
  messageId: string;
  conversationId: string;
  voiceId: string;
  model: string;
  actualModel?: string;
  textHash: string;
  blob: Blob;
  mimeType: string;
  createdAt: number;
}

export interface ClientErrorLogEntry {
  id: string;
  timestampMs: number;
  timestamp: string;
  source: string;
  code?: string;
  model?: string;
  statusCode?: number;
  message: string;
}

interface SettingKvRecord<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
}

interface WorkspaceRecord<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
}

// In-memory fallback for environments where IndexedDB is unavailable (e.g. restricted iframes or SSR)
const fallbackConversations = new Map<string, Conversation>();
const fallbackMessages = new Map<string, ChatMessage[]>();
const fallbackAudioCache = new Map<string, CachedAudioEntry>();
const fallbackSettingsKv = new Map<string, unknown>();
const fallbackBrainProfiles = new Map<string, BrainProfile>();
let fallbackUsageLogs: any[] = [];
let fallbackErrorLogs: ClientErrorLogEntry[] = [];
const fallbackWorkspaceState = new Map<string, unknown>();

function hashString(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16)}_${(h1 >>> 0).toString(16)}_${input.length}`;
}

export function buildAudioCacheKey(
  messageId: string,
  voiceId: string,
  model: string,
  text: string
): { cacheKey: string; textHash: string } {
  const normalizedText = (text || '').trim();
  const textHash = hashString(normalizedText);
  const cleanVoice = (voiceId || 'default').trim().toLowerCase();
  const cleanModel = (model || 'default').trim().toLowerCase();
  const cacheKey = `${messageId}::${cleanVoice}::${cleanModel}::${textHash}`;
  return { cacheKey, textHash };
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Names a conversation from the first 40 characters of its first message.
 */
export function deriveConversationTitle(firstMessage: string): string {
  const cleaned = (firstMessage || '')
    .replace(/^\[web search requested\]\s*/i, '')
    .replace(/^\[deep think reasoning\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'New Conversation';
  const sliced = cleaned.slice(0, 40).trim();
  return sliced || 'New Conversation';
}

function sortConversations(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => {
    if (Boolean(b.pinned) !== Boolean(a.pinned)) {
      return b.pinned ? 1 : -1;
    }
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window) || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(CONVERSATIONS_STORE)) {
          const convStore = db.createObjectStore(CONVERSATIONS_STORE, { keyPath: 'id' });
          convStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
          const msgStore = db.createObjectStore(MESSAGES_STORE, { keyPath: 'id' });
          msgStore.createIndex('conversationId', 'conversationId', { unique: false });
        }
        if (!db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
          const audioStore = db.createObjectStore(AUDIO_CACHE_STORE, { keyPath: 'cacheKey' });
          audioStore.createIndex('messageId', 'messageId', { unique: false });
          audioStore.createIndex('conversationId', 'conversationId', { unique: false });
        }
        if (!db.objectStoreNames.contains(SETTINGS_KV_STORE)) {
          db.createObjectStore(SETTINGS_KV_STORE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(BRAIN_PROFILE_STORE)) {
          db.createObjectStore(BRAIN_PROFILE_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(USAGE_LOGS_STORE)) {
          const usageStore = db.createObjectStore(USAGE_LOGS_STORE, { keyPath: 'id' });
          usageStore.createIndex('timestampMs', 'timestampMs', { unique: false });
        }
        if (!db.objectStoreNames.contains(ERROR_LOGS_STORE)) {
          const errStore = db.createObjectStore(ERROR_LOGS_STORE, { keyPath: 'id' });
          errStore.createIndex('timestampMs', 'timestampMs', { unique: false });
        }
        if (!db.objectStoreNames.contains(WORKSPACE_STATE_STORE)) {
          db.createObjectStore(WORKSPACE_STATE_STORE, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        console.warn('[localChatDb] IndexedDB blocked or failed, using memory fallback:', request.error);
        resolve(null);
      };
    } catch (err) {
      console.warn('[localChatDb] IndexedDB initialization failed, using memory fallback:', err);
      resolve(null);
    }
  });

  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export const localChatDb = {
  async ensureReady(): Promise<boolean> {
    const db = await openDatabase();
    return Boolean(db);
  },

  async listConversations(): Promise<Conversation[]> {
    const db = await openDatabase();
    if (!db) {
      return sortConversations(Array.from(fallbackConversations.values()));
    }
    const tx = db.transaction(CONVERSATIONS_STORE, 'readonly');
    const store = tx.objectStore(CONVERSATIONS_STORE);
    const items = await reqToPromise<Conversation[]>(store.getAll());
    await txDone(tx);
    return sortConversations(items || []);
  },

  async getConversation(id: string): Promise<Conversation | null> {
    if (!id) return null;
    const db = await openDatabase();
    if (!db) {
      return fallbackConversations.get(id) || null;
    }
    const tx = db.transaction(CONVERSATIONS_STORE, 'readonly');
    const store = tx.objectStore(CONVERSATIONS_STORE);
    const item = await reqToPromise<Conversation | undefined>(store.get(id));
    await txDone(tx);
    return item || null;
  },

  async createConversation(title?: string, personaId?: string, explicitId?: string): Promise<Conversation> {
    const now = new Date().toISOString();
    const conv: Conversation = {
      id: explicitId || generateUuid(),
      title: (title || '').trim().slice(0, 40) || 'New Conversation',
      personaId: personaId || 'empathetic_companion',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      pinned: false,
      previewMessage: '',
    };

    const db = await openDatabase();
    if (!db) {
      fallbackConversations.set(conv.id, conv);
      fallbackMessages.set(conv.id, []);
      return conv;
    }

    const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
    tx.objectStore(CONVERSATIONS_STORE).put(conv);
    await txDone(tx);
    return conv;
  },

  async renameConversation(
    id: string,
    title: string,
    isManual = true
  ): Promise<Conversation | null> {
    const cleanTitle = title.trim();
    if (!id || !cleanTitle) return null;

    const existing = await this.getConversation(id);
    if (!existing) return null;

    // Never allow auto-titling to overwrite a manual user rename
    if (!isManual && existing.metadata?.customTitle) {
      return existing;
    }

    const updated: Conversation = {
      ...existing,
      title: cleanTitle,
      updatedAt: new Date().toISOString(),
      metadata: {
        ...(existing.metadata || {}),
        customTitle: isManual ? true : Boolean(existing.metadata?.customTitle),
      },
    };

    const db = await openDatabase();
    if (!db) {
      fallbackConversations.set(id, updated);
      return updated;
    }

    const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
    tx.objectStore(CONVERSATIONS_STORE).put(updated);
    await txDone(tx);
    return updated;
  },

  async togglePinConversation(id: string, pinned: boolean): Promise<Conversation | null> {
    const existing = await this.getConversation(id);
    if (!existing) return null;

    const updated: Conversation = {
      ...existing,
      pinned: Boolean(pinned),
    };

    const db = await openDatabase();
    if (!db) {
      fallbackConversations.set(id, updated);
      return updated;
    }

    const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
    tx.objectStore(CONVERSATIONS_STORE).put(updated);
    await txDone(tx);
    return updated;
  },

  async deleteConversation(id: string): Promise<boolean> {
    if (!id) return false;
    const db = await openDatabase();
    if (!db) {
      const existed = fallbackConversations.delete(id);
      fallbackMessages.delete(id);
      for (const [k, entry] of fallbackAudioCache.entries()) {
        if (entry.conversationId === id) {
          fallbackAudioCache.delete(k);
        }
      }
      return existed;
    }

    const stores = db.objectStoreNames.contains(AUDIO_CACHE_STORE)
      ? [CONVERSATIONS_STORE, MESSAGES_STORE, AUDIO_CACHE_STORE]
      : [CONVERSATIONS_STORE, MESSAGES_STORE];
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(CONVERSATIONS_STORE).delete(id);
    const msgStore = tx.objectStore(MESSAGES_STORE);
    const index = msgStore.index('conversationId');
    const keys = await reqToPromise<IDBValidKey[]>(index.getAllKeys(id));
    for (const key of keys || []) {
      msgStore.delete(key);
    }

    if (db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
      const audioStore = tx.objectStore(AUDIO_CACHE_STORE);
      const audioConvIdx = audioStore.index('conversationId');
      const audioKeys = await reqToPromise<IDBValidKey[]>(audioConvIdx.getAllKeys(id));
      for (const aKey of audioKeys || []) {
        audioStore.delete(aKey);
      }
    }

    await txDone(tx);
    return true;
  },

  async getMessages(conversationId: string): Promise<ChatMessage[]> {
    if (!conversationId) return [];
    const db = await openDatabase();
    if (!db) {
      const list = fallbackMessages.get(conversationId) || [];
      return [...list].sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
    }

    const tx = db.transaction(MESSAGES_STORE, 'readonly');
    const index = tx.objectStore(MESSAGES_STORE).index('conversationId');
    const items = await reqToPromise<ChatMessage[]>(index.getAll(conversationId));
    await txDone(tx);

    const seen = new Set<string>();
    const deduped: ChatMessage[] = [];
    for (const m of items || []) {
      if (m.id && !seen.has(m.id)) {
        seen.add(m.id);
        deduped.push(m);
      }
    }
    return deduped.sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
  },

  async addMessage(
    conversationId: string,
    message: Omit<ChatMessage, 'id' | 'conversationId' | 'createdAt'> & {
      id?: string;
      createdAt?: string;
    }
  ): Promise<ChatMessage> {
    const now = message.createdAt || new Date().toISOString();
    const savedMsg: ChatMessage = {
      id: message.id || generateUuid(),
      conversationId,
      role: message.role,
      content: message.content,
      createdAt: now,
      status: message.status || 'complete',
      metadata: message.metadata,
    };

    let conv = await this.getConversation(conversationId);
    if (!conv) {
      const title =
        savedMsg.role === 'user'
          ? deriveConversationTitle(savedMsg.content)
          : 'New Conversation';
      conv = await this.createConversation(title, undefined, conversationId);
    }

    const shouldRenameFromFirst =
      savedMsg.role === 'user' &&
      (conv.messageCount || 0) === 0 &&
      (conv.title === 'New Conversation' || !conv.title.trim()) &&
      !conv.metadata?.customTitle;

    const updatedConv: Conversation = {
      ...conv,
      title: shouldRenameFromFirst ? deriveConversationTitle(savedMsg.content) : conv.title,
      updatedAt: now,
      messageCount: (conv.messageCount || 0) + 1,
      previewMessage: savedMsg.content.slice(0, 120),
    };

    const db = await openDatabase();
    if (!db) {
      const existingMsgs = fallbackMessages.get(conversationId) || [];
      fallbackMessages.set(conversationId, [...existingMsgs, savedMsg]);
      fallbackConversations.set(conversationId, updatedConv);
      return savedMsg;
    }

    const tx = db.transaction([CONVERSATIONS_STORE, MESSAGES_STORE], 'readwrite');
    tx.objectStore(MESSAGES_STORE).put(savedMsg);
    tx.objectStore(CONVERSATIONS_STORE).put(updatedConv);
    await txDone(tx);
    return savedMsg;
  },

  async deleteMessage(messageId: string, conversationId?: string): Promise<void> {
    if (!messageId) return;
    await this.deleteAudioForMessage(messageId);
    const db = await openDatabase();
    if (!db) {
      if (conversationId && fallbackMessages.has(conversationId)) {
        fallbackMessages.set(
          conversationId,
          (fallbackMessages.get(conversationId) || []).filter((m) => m.id !== messageId)
        );
      } else {
        for (const [cid, list] of fallbackMessages.entries()) {
          fallbackMessages.set(
            cid,
            list.filter((m) => m.id !== messageId)
          );
        }
      }
      return;
    }

    const tx = db.transaction(MESSAGES_STORE, 'readwrite');
    tx.objectStore(MESSAGES_STORE).delete(messageId);
    await txDone(tx);
  },

  async getCachedAudio(
    messageId: string,
    voiceId: string,
    model: string,
    text: string
  ): Promise<CachedAudioEntry | null> {
    if (!messageId || !text.trim()) return null;
    const { cacheKey } = buildAudioCacheKey(messageId, voiceId, model, text);
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
      return fallbackAudioCache.get(cacheKey) || null;
    }

    const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
    const item = await reqToPromise<CachedAudioEntry | undefined>(
      tx.objectStore(AUDIO_CACHE_STORE).get(cacheKey)
    );
    await txDone(tx);
    return item || null;
  },

  async saveCachedAudio(params: {
    messageId: string;
    conversationId: string;
    voiceId: string;
    model: string;
    actualModel?: string;
    text: string;
    blob: Blob;
    mimeType?: string;
  }): Promise<void> {
    if (!params.messageId || !params.blob || params.blob.size === 0) return;
    const { cacheKey, textHash } = buildAudioCacheKey(
      params.messageId,
      params.voiceId,
      params.model,
      params.text
    );
    const entry: CachedAudioEntry = {
      cacheKey,
      messageId: params.messageId,
      conversationId: params.conversationId || '',
      voiceId: (params.voiceId || 'default').trim().toLowerCase(),
      model: (params.model || 'default').trim().toLowerCase(),
      actualModel: (params.actualModel || params.model || 'default').trim().toLowerCase(),
      textHash,
      blob: params.blob,
      mimeType: params.mimeType || params.blob.type || 'audio/wav',
      createdAt: Date.now(),
    };

    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
      fallbackAudioCache.set(cacheKey, entry);
      return;
    }

    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    tx.objectStore(AUDIO_CACHE_STORE).put(entry);
    await txDone(tx);
  },

  async deleteAudioForMessage(messageId: string): Promise<void> {
    if (!messageId) return;
    for (const [k, entry] of fallbackAudioCache.entries()) {
      if (entry.messageId === messageId) {
        fallbackAudioCache.delete(k);
      }
    }
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(AUDIO_CACHE_STORE)) return;

    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(AUDIO_CACHE_STORE);
    const index = store.index('messageId');
    const keys = await reqToPromise<IDBValidKey[]>(index.getAllKeys(messageId));
    for (const key of keys || []) {
      store.delete(key);
    }
    await txDone(tx);
  },

  async deleteAudioForConversation(conversationId: string): Promise<void> {
    if (!conversationId) return;
    for (const [k, entry] of fallbackAudioCache.entries()) {
      if (entry.conversationId === conversationId) {
        fallbackAudioCache.delete(k);
      }
    }
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(AUDIO_CACHE_STORE)) return;

    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(AUDIO_CACHE_STORE);
    const index = store.index('conversationId');
    const keys = await reqToPromise<IDBValidKey[]>(index.getAllKeys(conversationId));
    for (const key of keys || []) {
      store.delete(key);
    }
    await txDone(tx);
  },

  async getAudioCacheStats(): Promise<{ entryCount: number; totalBytes: number }> {
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
      let totalBytes = 0;
      for (const entry of fallbackAudioCache.values()) {
        totalBytes += entry.blob?.size || 0;
      }
      return { entryCount: fallbackAudioCache.size, totalBytes };
    }

    const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
    const items = await reqToPromise<CachedAudioEntry[]>(tx.objectStore(AUDIO_CACHE_STORE).getAll());
    await txDone(tx);

    let totalBytes = 0;
    for (const entry of items || []) {
      totalBytes += entry.blob?.size || 0;
    }
    return { entryCount: (items || []).length, totalBytes };
  },

  async searchConversations(
    query: string
  ): Promise<Array<{ conversation: Conversation; matchedSnippet?: string }>> {
    const clean = (query || '').trim().toLowerCase();
    const allConvs = await this.listConversations();
    if (!clean) {
      return allConvs.map((c) => ({ conversation: c }));
    }

    const db = await openDatabase();
    const allMessages: ChatMessage[] = [];
    if (!db) {
      for (const msgs of fallbackMessages.values()) {
        allMessages.push(...msgs);
      }
    } else {
      const tx = db.transaction(MESSAGES_STORE, 'readonly');
      const items = await reqToPromise<ChatMessage[]>(tx.objectStore(MESSAGES_STORE).getAll());
      await txDone(tx);
      if (items) allMessages.push(...items);
    }

    const msgMatchByConv = new Map<string, string>();
    for (const m of allMessages) {
      if (m.content && m.content.toLowerCase().includes(clean) && !msgMatchByConv.has(m.conversationId)) {
        msgMatchByConv.set(m.conversationId, m.content.slice(0, 140));
      }
    }

    const results: Array<{ conversation: Conversation; matchedSnippet?: string }> = [];
    for (const conv of allConvs) {
      const titleMatch = conv.title.toLowerCase().includes(clean);
      const previewMatch = Boolean(conv.previewMessage?.toLowerCase().includes(clean));
      const msgSnippet = msgMatchByConv.get(conv.id);

      if (titleMatch || previewMatch || msgSnippet) {
        results.push({
          conversation: conv,
          matchedSnippet: msgSnippet || conv.previewMessage,
        });
      }
    }
    return results;
  },

  async clearAllConversations(): Promise<void> {
    fallbackConversations.clear();
    fallbackMessages.clear();
    fallbackAudioCache.clear();
    const db = await openDatabase();
    if (!db) {
      return;
    }

    const stores = db.objectStoreNames.contains(AUDIO_CACHE_STORE)
      ? [CONVERSATIONS_STORE, MESSAGES_STORE, AUDIO_CACHE_STORE]
      : [CONVERSATIONS_STORE, MESSAGES_STORE];
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(CONVERSATIONS_STORE).clear();
    tx.objectStore(MESSAGES_STORE).clear();
    if (db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
      tx.objectStore(AUDIO_CACHE_STORE).clear();
    }
    await txDone(tx);
  },

  // =========================================================================
  // Settings Key-Value Store (ordinary non-secret settings & status flags)
  // =========================================================================
  async getSetting<T = unknown>(key: string): Promise<T | null> {
    if (!key) return null;
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(SETTINGS_KV_STORE)) {
      return fallbackSettingsKv.has(key) ? (fallbackSettingsKv.get(key) as T) : null;
    }

    const tx = db.transaction(SETTINGS_KV_STORE, 'readonly');
    const item = await reqToPromise<SettingKvRecord<T> | undefined>(
      tx.objectStore(SETTINGS_KV_STORE).get(key)
    );
    await txDone(tx);
    return item ? item.value : null;
  },

  async setSetting<T = unknown>(key: string, value: T): Promise<void> {
    if (!key) return;
    fallbackSettingsKv.set(key, value);
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(SETTINGS_KV_STORE)) {
      return;
    }

    const record: SettingKvRecord<T> = {
      key,
      value,
      updatedAt: Date.now(),
    };
    const tx = db.transaction(SETTINGS_KV_STORE, 'readwrite');
    tx.objectStore(SETTINGS_KV_STORE).put(record);
    await txDone(tx);
  },

  async removeSetting(key: string): Promise<void> {
    if (!key) return;
    fallbackSettingsKv.delete(key);
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(SETTINGS_KV_STORE)) {
      return;
    }

    const tx = db.transaction(SETTINGS_KV_STORE, 'readwrite');
    tx.objectStore(SETTINGS_KV_STORE).delete(key);
    await txDone(tx);
  },

  // =========================================================================
  // Brain Profile Store (persona, tone sliders, theme, voice settings)
  // =========================================================================
  async getBrainProfile(id = 'jexa-core'): Promise<BrainProfile | null> {
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(BRAIN_PROFILE_STORE)) {
      return fallbackBrainProfiles.get(id) || null;
    }
    const tx = db.transaction(BRAIN_PROFILE_STORE, 'readonly');
    const item = await reqToPromise<BrainProfile | undefined>(
      tx.objectStore(BRAIN_PROFILE_STORE).get(id)
    );
    await txDone(tx);
    return item || null;
  },

  async saveBrainProfile(profile: BrainProfile): Promise<void> {
    if (!profile?.id) return;
    fallbackBrainProfiles.set(profile.id, profile);
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(BRAIN_PROFILE_STORE)) {
      return;
    }
    const tx = db.transaction(BRAIN_PROFILE_STORE, 'readwrite');
    tx.objectStore(BRAIN_PROFILE_STORE).put(profile);
    await txDone(tx);
  },

  // =========================================================================
  // Usage Logs Store (verified & estimated token accounting)
  // =========================================================================
  async getUsageLogs(maxEntries = 500): Promise<any[]> {
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(USAGE_LOGS_STORE)) {
      return [...fallbackUsageLogs].slice(-maxEntries);
    }
    const tx = db.transaction(USAGE_LOGS_STORE, 'readonly');
    const items = await reqToPromise<any[]>(tx.objectStore(USAGE_LOGS_STORE).getAll());
    await txDone(tx);
    return (items || [])
      .sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0))
      .slice(-maxEntries);
  },

  async appendUsageLog(entry: any, maxEntries = 500): Promise<void> {
    if (!entry?.id) return;
    fallbackUsageLogs.push(entry);
    if (fallbackUsageLogs.length > maxEntries) {
      fallbackUsageLogs = fallbackUsageLogs.slice(-maxEntries);
    }

    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(USAGE_LOGS_STORE)) {
      return;
    }
    const tx = db.transaction(USAGE_LOGS_STORE, 'readwrite');
    const store = tx.objectStore(USAGE_LOGS_STORE);
    store.put(entry);

    const allKeys = await reqToPromise<IDBValidKey[]>(store.getAllKeys());
    if (allKeys && allKeys.length > maxEntries) {
      const items = await reqToPromise<any[]>(store.getAll());
      const sorted = (items || []).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
      const excess = sorted.length - maxEntries;
      for (let i = 0; i < excess; i++) {
        if (sorted[i]?.id) store.delete(sorted[i].id);
      }
    }
    await txDone(tx);
  },

  async replaceUsageLogs(entries: any[]): Promise<void> {
    fallbackUsageLogs = [...entries];
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(USAGE_LOGS_STORE)) {
      return;
    }
    const tx = db.transaction(USAGE_LOGS_STORE, 'readwrite');
    const store = tx.objectStore(USAGE_LOGS_STORE);
    store.clear();
    for (const entry of entries) {
      if (entry?.id) store.put(entry);
    }
    await txDone(tx);
  },

  async clearUsageLogs(): Promise<void> {
    fallbackUsageLogs = [];
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(USAGE_LOGS_STORE)) {
      return;
    }
    const tx = db.transaction(USAGE_LOGS_STORE, 'readwrite');
    tx.objectStore(USAGE_LOGS_STORE).clear();
    await txDone(tx);
  },

  // =========================================================================
  // Client Error Logs Store (scrubbed runtime & provider errors)
  // =========================================================================
  async getErrorLogs(maxEntries = 150): Promise<ClientErrorLogEntry[]> {
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(ERROR_LOGS_STORE)) {
      return [...fallbackErrorLogs].slice(-maxEntries);
    }
    const tx = db.transaction(ERROR_LOGS_STORE, 'readonly');
    const items = await reqToPromise<ClientErrorLogEntry[]>(tx.objectStore(ERROR_LOGS_STORE).getAll());
    await txDone(tx);
    return (items || [])
      .sort((a, b) => a.timestampMs - b.timestampMs)
      .slice(-maxEntries);
  },

  async appendErrorLog(entry: ClientErrorLogEntry, maxEntries = 150): Promise<void> {
    if (!entry?.id) return;
    fallbackErrorLogs.push(entry);
    if (fallbackErrorLogs.length > maxEntries) {
      fallbackErrorLogs = fallbackErrorLogs.slice(-maxEntries);
    }

    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(ERROR_LOGS_STORE)) {
      return;
    }
    const tx = db.transaction(ERROR_LOGS_STORE, 'readwrite');
    const store = tx.objectStore(ERROR_LOGS_STORE);
    store.put(entry);
    const items = await reqToPromise<ClientErrorLogEntry[]>(store.getAll());
    if (items && items.length > maxEntries) {
      const sorted = [...items].sort((a, b) => a.timestampMs - b.timestampMs);
      const excess = sorted.length - maxEntries;
      for (let i = 0; i < excess; i++) {
        store.delete(sorted[i].id);
      }
    }
    await txDone(tx);
  },

  async clearErrorLogs(): Promise<void> {
    fallbackErrorLogs = [];
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(ERROR_LOGS_STORE)) {
      return;
    }
    const tx = db.transaction(ERROR_LOGS_STORE, 'readwrite');
    tx.objectStore(ERROR_LOGS_STORE).clear();
    await txDone(tx);
  },

  // =========================================================================
  // Workspace State Store (projects, schedules, plugins, images)
  // =========================================================================
  async getWorkspaceItem<T = unknown>(key: string): Promise<T | null> {
    if (!key) return null;
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(WORKSPACE_STATE_STORE)) {
      return fallbackWorkspaceState.has(key) ? (fallbackWorkspaceState.get(key) as T) : null;
    }
    const tx = db.transaction(WORKSPACE_STATE_STORE, 'readonly');
    const item = await reqToPromise<WorkspaceRecord<T> | undefined>(
      tx.objectStore(WORKSPACE_STATE_STORE).get(key)
    );
    await txDone(tx);
    return item ? item.value : null;
  },

  async setWorkspaceItem<T = unknown>(key: string, value: T): Promise<void> {
    if (!key) return;
    fallbackWorkspaceState.set(key, value);
    const db = await openDatabase();
    if (!db || !db.objectStoreNames.contains(WORKSPACE_STATE_STORE)) {
      return;
    }
    const record: WorkspaceRecord<T> = {
      key,
      value,
      updatedAt: Date.now(),
    };
    const tx = db.transaction(WORKSPACE_STATE_STORE, 'readwrite');
    tx.objectStore(WORKSPACE_STATE_STORE).put(record);
    await txDone(tx);
  },
};
