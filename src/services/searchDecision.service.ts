export interface ClientSearchDecision {
  shouldSearch: boolean;
  query: string;
  reason?: string;
  category:
    | 'manual_user_toggle'
    | 'sierra_leone_local'
    | 'explicit_search'
    | 'current_events'
    | 'sports_scores'
    | 'live_rates'
    | 'new_products'
    | 'templates_or_guidelines'
    | 'technical_docs'
    | 'none';
  isManual?: boolean;
  urlsToInspect?: string[];
}

export class ClientSearchDecisionService {
  public static evaluate(
    message: string,
    userContext?: { location?: string; timezone?: string; userName?: string },
    recentDialogue?: string
  ): ClientSearchDecision {
    const raw = (message || '').trim();
    if (!raw) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Empty message', isManual: false };
    }

    // 1. Manual [Web Search Requested] toggle from composer
    if (/\[web\s+search\s+requested\]/i.test(raw)) {
      const clean = this.cleanQuery(raw);
      return {
        shouldSearch: true,
        query: clean,
        category: 'manual_user_toggle',
        reason: 'User explicitly enabled Search Web in composer',
        isManual: true,
      };
    }

    const lower = raw.toLowerCase();

    // 2. Negative rules — never trigger automatic search
    if (
      /^(hi|hello|hey|yo|howdy|good\s+(morning|afternoon|evening|day)|how\s+are\s+you|what's\s+up|sup|jexa|hey\s+jexa)\b[!.?]*$/i.test(
        lower
      )
    ) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Greeting', isManual: false };
    }

    if (
      /^(who\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do|tell\s+me\s+about\s+yourself|who\s+made\s+you)\b/i.test(
        lower
      )
    ) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Identity query', isManual: false };
    }

    if (
      /^(remember\s+that|save\s+(this\s+)?to\s+memory|my\s+name\s+is|i\s+prefer|note\s+that|don't\s+forget)\b/i.test(
        lower
      )
    ) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Preference statement', isManual: false };
    }

    if (
      /(check\s+all\s+systems|system\s+health|run\s+diagnostics|check\s+system\s+status|diagnose\s+system)\b/i.test(
        lower
      )
    ) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Local diagnostics query', isManual: false };
    }

    if (/^(\d+\s*[\+\-\*\/]\s*\d+|what\s+is\s+\d+\s*[\+\-\*\/]|calculate\s+\d+)\b/i.test(lower)) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Simple math', isManual: false };
    }

    if (
      /^(write|generate|create|tell)\s+(me\s+)?(a|an)?\s*(poem|story|bedtime\s+story|song|joke|essay|rhyme|haiku)\b/i.test(
        lower
      )
    ) {
      return { shouldSearch: false, query: '', category: 'none', reason: 'Creative writing', isManual: false };
    }

    // 3. Sierra Leone / EDSA utilities
    if (/\bedsa\b/i.test(lower) || lower.includes('electricity distribution and supply authority')) {
      const clean = this.cleanQuery(raw).replace(/\bedsa\b/gi, '').trim();
      return {
        shouldSearch: true,
        query: `EDSA Sierra Leone electricity outage news announcement ${clean}`.trim(),
        category: 'sierra_leone_local',
        reason: 'Sierra Leone local utility update',
        isManual: false,
      };
    }

    const slLoc = Boolean(userContext?.location && /sierra\s+leone|freetown|salone/i.test(userContext.location));
    const mentionsSl = /(sierra\s+leone|freetown|salone|bo\s+city|makeni|kenema)/i.test(lower);
    const mentionsPower = /(power\s+outage|blackout|electricity\s+outage|no\s+light|power\s+cut)/i.test(lower);
    if ((slLoc || mentionsSl) && mentionsPower) {
      return {
        shouldSearch: true,
        query: `EDSA Sierra Leone electricity blackout update ${this.cleanQuery(raw)}`.trim(),
        category: 'sierra_leone_local',
        reason: 'Sierra Leone power status inquiry',
        isManual: false,
      };
    }

    // 4. URLs / Website inspection
    const urlMatches = raw.match(/(https?:\/\/[^\s<>"'{}|\\^`]+)/gi) || [];
    const urls = Array.from(new Set(urlMatches.map((u) => u.replace(/[.,;!?)]+$/, ''))));
    if (
      urls.length > 0 &&
      /(research|check|inspect|analyze|summarize|read|look\s*at|visit|about|content\s+of)/i.test(lower)
    ) {
      return {
        shouldSearch: true,
        query: this.cleanQuery(raw) || urls[0],
        category: 'explicit_search',
        reason: 'User asked to inspect a specific URL',
        isManual: false,
        urlsToInspect: urls,
      };
    }

    // 5. Explicit search phrases
    if (
      !/\b(?:binary|linear|depth[-\s]first|breadth[-\s]first|tree|graph)\s+search\b/i.test(raw)
    ) {
      const explicitPatterns = [
        /^(?:please\s+|can\s+you\s+)?(?:search|browse|look\s*up|google|find\s+online|research|verify\s+online)\s+(?:the\s+web\s+for|the\s+internet\s+for|online\s+for|for)?\s*(.+)/i,
        /^(?:can\s+you\s+)?(?:search|find\s+sources\s+for|look\s*up)\s+(.+)/i,
      ];
      for (const pat of explicitPatterns) {
        const m = raw.match(pat);
        if (m && m[1]?.trim().length > 2) {
          let query = this.cleanQuery(m[1]);
          if (recentDialogue && /^(?:that|it|this|them)(?:\s+online)?$/i.test(query)) {
            const last = recentDialogue.split('\n').filter(Boolean).pop() || '';
            const topic = last.replace(/^[A-Z]+:\s*/, '').slice(0, 120).trim();
            if (topic.length > 3) query = this.cleanQuery(topic);
          }
          return {
            shouldSearch: true,
            query,
            category: 'explicit_search',
            reason: 'Explicit online search request',
            isManual: false,
          };
        }
      }
    }

    // 6. Live news / sports / rates / weather / recent temporal events
    if (
      /(latest\s+news|breaking\s+news|news\s+today|today's\s+news|stock\s+price|bitcoin\s+price|crypto\s+price|exchange\s+rate|weather\s+in|weather\s+today|forecast\s+for|current\s+(?:ceo|president|prime\s+minister)\s+of|who\s+is\s+the\s+current)/i.test(
        lower
      )
    ) {
      return {
        shouldSearch: true,
        query: this.cleanQuery(raw),
        category: 'current_events',
        reason: 'Real-time facts, rates, weather, or current events query',
        isManual: false,
      };
    }

    if (
      /\b(2025|2026|2027)\b/.test(lower) &&
      /(latest|recent|current|news|release|update|winner|score|status|happened)/i.test(lower)
    ) {
      return {
        shouldSearch: true,
        query: this.cleanQuery(raw),
        category: 'current_events',
        reason: 'Recent event/release status query',
        isManual: false,
      };
    }

    return {
      shouldSearch: false,
      query: '',
      category: 'none',
      reason: 'Answerable directly without forced pre-search',
      isManual: false,
    };
  }

  public static cleanQuery(query: string): string {
    const cleaned = (query || '')
      .replace(/\[web\s+search\s+requested\]/gi, '')
      .replace(/^(?:please\s+|can\s+you\s+)?(?:search\s+(?:the\s+web\s+|online\s+)?for|search|find|look\s*up|google|browse\s+for)\s+/i, '')
      .replace(/[?!.]+$/, '')
      .trim();
    return cleaned || (query || '').trim();
  }
}
