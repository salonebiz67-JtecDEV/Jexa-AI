import { localChatDb, ClientErrorLogEntry } from './localChatDb';

const MAX_CLIENT_ERRORS = 150;

function generateErrorId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `err-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function scrubErrorString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/tvly-[0-9A-Za-z\-_]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-_.~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_KEY]')
    .trim()
    .slice(0, 1000);
}

class LocalErrorLogService {
  private entries: ClientErrorLogEntry[] = [];

  public hydrate(entries: ClientErrorLogEntry[]): void {
    if (!Array.isArray(entries)) return;
    this.entries = [...entries]
      .sort((a, b) => a.timestampMs - b.timestampMs)
      .slice(-MAX_CLIENT_ERRORS);
  }

  public record(params: {
    source: string;
    message: string;
    code?: string;
    model?: string;
    statusCode?: number;
  }): ClientErrorLogEntry {
    const now = Date.now();
    const entry: ClientErrorLogEntry = {
      id: generateErrorId(),
      timestampMs: now,
      timestamp: new Date(now).toISOString(),
      source: scrubErrorString(params.source) || 'client',
      code: params.code ? scrubErrorString(params.code) : undefined,
      model: params.model ? scrubErrorString(params.model) : undefined,
      statusCode: typeof params.statusCode === 'number' ? params.statusCode : undefined,
      message: scrubErrorString(params.message) || 'Unknown error',
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_CLIENT_ERRORS) {
      this.entries = this.entries.slice(-MAX_CLIENT_ERRORS);
    }

    void localChatDb.appendErrorLog(entry, MAX_CLIENT_ERRORS).catch(() => {
      // Ignore IndexedDB errors during error recording
    });

    return entry;
  }

  public listRecent(limit = 20): ClientErrorLogEntry[] {
    const cleanLimit = Math.min(Math.max(1, Math.round(limit)), MAX_CLIENT_ERRORS);
    return [...this.entries].slice(-cleanLimit).reverse();
  }

  public async clear(): Promise<void> {
    this.entries = [];
    await localChatDb.clearErrorLogs();
  }
}

export const LocalErrorLog = new LocalErrorLogService();
