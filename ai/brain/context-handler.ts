import { JEXA_IDENTITY } from './identity';
import { PERSONALITY_PRESETS } from './personality';
import { PersonalityStyle } from '../../shared/types/brain';
import { ChatMessage, ClientHistoryMessage } from '../../shared/types/chat';

export interface AvailableToolSummary {
  name: string;
  description?: string;
}

export interface AssembleContextOptions {
  personality?: PersonalityStyle;
  aboutMe?: string;
  behaviorInstructions?: string;
  history?: ClientHistoryMessage[];
  recentMessages?: ChatMessage[];
  currentMessage?: string;
  userContext?: {
    userName?: string;
    timezone?: string;
    location?: string;
  };
  isVoiceMode?: boolean;
  compactLive?: boolean;
  isStandaloneOnDevice?: boolean;
  includeTools?: boolean;
  availableTools?: AvailableToolSummary[];
}

export interface PreparedContext {
  systemPrompt: string;
  formattedMessages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  hasNoEmojiPreference?: boolean;
  contextStats?: {
    aboutMeSourceChars: number;
    aboutMeIncludedChars: number;
    behaviorSourceChars: number;
    behaviorIncludedChars: number;
    totalHistoryMessages: number;
    verbatimMessagesCount: number;
    retrievedOlderCount: number;
    rollingSummaryChars: number;
    includedToolsCount: number;
  };
}

const MAX_INSTRUCTION_CHARS = 1500;
const RECENT_VERBATIM_LIMIT = 10;
const MAX_RETRIEVED_OLDER = 3;
const MAX_ROLLING_SUMMARY_CHARS = 850;
const MAX_RELEVANT_ABOUT_ME_CHARS = 650;
const MAX_BEHAVIOR_CHARS = 750;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'am', 'be', 'been', 'being',
  'i', 'me', 'my', 'mine', 'you', 'your', 'yours', 'we', 'our', 'they', 'their',
  'it', 'its', 'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom',
  'when', 'where', 'why', 'how', 'do', 'does', 'did', 'can', 'could', 'would',
  'should', 'will', 'shall', 'may', 'might', 'have', 'has', 'had', 'in', 'on',
  'at', 'to', 'for', 'of', 'with', 'from', 'by', 'about', 'as', 'into', 'and',
  'or', 'but', 'if', 'then', 'so', 'than', 'just', 'very', 'please', 'tell',
  'give', 'know', 'think', 'need', 'want', 'make', 'let',
]);

// Concept clusters improve semantic recall across casual phrasing, synonyms, and Krio terms
const SEMANTIC_CLUSTERS: string[][] = [
  ['name', 'call', 'called', 'identity', 'myself', 'who', 'nick', 'nickname'],
  ['work', 'job', 'career', 'role', 'developer', 'engineer', 'coding', 'code', 'project', 'app', 'build', 'building', 'startup', 'company', 'business', 'client', 'tech'],
  ['location', 'city', 'country', 'live', 'living', 'from', 'home', 'address', 'freetown', 'salone', 'sierra', 'leone', 'born'],
  ['family', 'sister', 'brother', 'mom', 'mother', 'dad', 'father', 'parent', 'wife', 'husband', 'partner', 'kid', 'child', 'children', 'son', 'daughter', 'friend', 'cousin'],
  ['birthday', 'bday', 'born', 'age', 'years', 'old', 'anniversary', 'date'],
  ['food', 'eat', 'eating', 'drink', 'coffee', 'tea', 'favorite', 'favourite', 'love', 'like', 'likes', 'prefer', 'preference', 'dislike', 'hate', 'music', 'hobby', 'sport', 'football'],
  ['study', 'school', 'college', 'university', 'learn', 'learning', 'degree', 'course', 'exam', 'wassce', 'python', 'api', 'json', 'linux', 'security', 'database', 'backend'],
  ['device', 'phone', 'android', 'mobile', 'pc', 'laptop', 'computer', 'free', 'tool', 'prompt', 'jexa', 'jtec'],
  ['schedule', 'routine', 'morning', 'night', 'sleep', 'wake', 'timezone', 'time', 'reminder', 'plan', 'goal', 'goals'],
  ['power', 'electricity', 'edsa', 'light', 'outage', 'blackout', 'cam', 'wetin'],
  ['style', 'tone', 'short', 'concise', 'detailed', 'emoji', 'emojis', 'language', 'format', 'Direct'],
];

const TOKEN_CLUSTER_MAP = new Map<string, number[]>();
SEMANTIC_CLUSTERS.forEach((group, idx) => {
  for (const word of group) {
    const key = stemToken(word);
    const list = TOKEN_CLUSTER_MAP.get(key) || [];
    if (!list.includes(idx)) list.push(idx);
    TOKEN_CLUSTER_MAP.set(key, list);
  }
});

function stemToken(raw: string): string {
  let t = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (t.length <= 3) return t;
  if (t.endsWith('ies') && t.length > 4) return t.slice(0, -3) + 'y';
  if (t.endsWith('ing') && t.length > 5) return t.slice(0, -3);
  if (t.endsWith('ed') && t.length > 4) return t.slice(0, -2);
  if (t.endsWith('es') && t.length > 4) return t.slice(0, -2);
  if (t.endsWith('s') && t.length > 3 && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

function tokenizeSignificant(text: string): string[] {
  const words = (text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  return Array.from(new Set(words.map(stemToken)));
}

function trigrams(s: string): Set<string> {
  const clean = ` ${s.toLowerCase().replace(/[^a-z0-9]/g, '')} `;
  const set = new Set<string>();
  for (let i = 0; i <= clean.length - 3; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function approxTokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  if (a.startsWith(b) || b.startsWith(a)) return 0.75;
  const ta = trigrams(a);
  const tb = trigrams(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let overlap = 0;
  for (const g of ta) {
    if (tb.has(g)) overlap++;
  }
  const sim = overlap / Math.max(ta.size, tb.size);
  return sim >= 0.45 ? sim : 0;
}

function scoreSegmentRelevance(queryText: string, segmentText: string): number {
  const qTokens = tokenizeSignificant(queryText);
  const sTokens = tokenizeSignificant(segmentText);
  if (qTokens.length === 0 || sTokens.length === 0) return 0;

  let score = 0;
  const qClusters = new Set<number>();
  for (const qt of qTokens) {
    for (const cid of TOKEN_CLUSTER_MAP.get(qt) || []) qClusters.add(cid);
  }

  for (const qt of qTokens) {
    let bestTokenSim = 0;
    for (const st of sTokens) {
      const sim = approxTokenSimilarity(qt, st);
      if (sim > bestTokenSim) bestTokenSim = sim;
    }
    if (bestTokenSim > 0) {
      score += bestTokenSim * 3;
    }
  }

  if (qClusters.size > 0) {
    const matchedClusters = new Set<number>();
    for (const st of sTokens) {
      for (const cid of TOKEN_CLUSTER_MAP.get(st) || []) {
        if (qClusters.has(cid)) matchedClusters.add(cid);
      }
    }
    score += matchedClusters.size * 1.4;
  }

  return score;
}

function isPureCasualGreeting(text: string): boolean {
  const t = (text || '').trim().toLowerCase();
  if (!t || t.length > 36) return false;
  return /^(hi|hello|hey|yo|sup|howdy|jexa|hey\s+jexa|hi\s+jexa|yo\s+jexa|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|ty|ok|okay|cool|nice|great|got\s+it|bye|goodbye)[!.?,\s]*$/i.test(
    t
  );
}

function isBroadProfileQuery(text: string): boolean {
  return /\b(?:who\s+am\s+i|what\s+do\s+you\s+know\s+about\s+me|about\s+me|my\s+profile|my\s+info|my\s+details|what\s+did\s+i\s+tell\s+you\s+about\s+myself|summarize\s+me)\b/i.test(
    text || ''
  );
}

function hasBackReferenceCue(text: string): boolean {
  return /\b(?:earlier|before|previously|previous|last\s+time|that\s+(?:thing|idea|topic|plan|option|point|project|bug|issue|file)|where\s+we\s+(?:stopped|left\s+off)|what\s+we\s+(?:discussed|talked)|you\s+(?:said|mentioned|suggested)|go\s+back\s+to|continue\s+(?:that|from|with))\b/i.test(
    text || ''
  );
}

function splitProfileSegments(aboutMe: string): string[] {
  const lines = aboutMe
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const segments: string[] = [];
  for (const line of lines) {
    if (line.length <= 140) {
      segments.push(line);
      continue;
    }
    const sentences = line
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    segments.push(...(sentences.length > 0 ? sentences : [line]));
  }
  return segments;
}

function selectRelevantAboutMe(
  cleanAboutMe: string,
  currentMessage: string,
  recentUserTurns: string[]
): string {
  if (!cleanAboutMe) return '';

  const isGreeting = isPureCasualGreeting(currentMessage);
  if (isBroadProfileQuery(currentMessage)) {
    return cleanAboutMe.slice(0, MAX_INSTRUCTION_CHARS);
  }

  // On tiny casual greetings with no substantive question, skip dumping the bio
  if (isGreeting) {
    return '';
  }

  // Very short personal note can be included cleanly when non-greeting conversation occurs
  if (cleanAboutMe.length <= 160) {
    return cleanAboutMe;
  }

  const segments = splitProfileSegments(cleanAboutMe);
  const queryWindow = [currentMessage, ...recentUserTurns.slice(-1)].filter(Boolean).join(' ');

  const scored = segments.map((text, idx) => {
    const relevance = scoreSegmentRelevance(queryWindow, text);
    const isShortIdentityLine =
      idx === 0 &&
      text.length <= 70 &&
      /\b(?:name\s+is|i'?m\s+|call\s+me)\b/i.test(text);
    return {
      idx,
      text,
      score: relevance + (isShortIdentityLine ? 0.8 : 0),
    };
  });

  const relevant = scored
    .filter((item) => item.score >= 1.4)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  if (relevant.length === 0) {
    // Include at most a tiny primary identity anchor if one exists cleanly
    const identityLine = scored.find(
      (s) => s.text.length <= 65 && /\b(?:name\s+is|i'?m\s+|call\s+me)\b/i.test(s.text)
    );
    return identityLine ? identityLine.text : '';
  }

  const selectedIndices = new Set<number>();
  let totalChars = 0;
  for (const item of relevant) {
    if (totalChars + item.text.length + 1 > MAX_RELEVANT_ABOUT_ME_CHARS) break;
    selectedIndices.add(item.idx);
    totalChars += item.text.length + 1;
  }

  return segments.filter((_, idx) => selectedIndices.has(idx)).join('\n');
}

function compactBehaviorRules(cleanBehavior: string, isGreeting: boolean): string {
  if (!cleanBehavior) return '';
  const lines = cleanBehavior
    .split(/\r?\n+/)
    .map((l) => l.replace(/^[•\-*\d.)\s]+/, '').trim())
    .filter(Boolean);

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const key = line.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(line);
    }
  }

  const compact = deduped.join('; ');
  const limit = isGreeting ? 220 : MAX_BEHAVIOR_CHARS;
  return compact.length <= limit ? compact : compact.slice(0, limit - 1).trimEnd() + '…';
}

function condenseMessageForSummary(role: 'user' | 'assistant', content: string): string {
  const clean = content
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\s+/g, ' ')
    .trim();
  const limit = role === 'user' ? 120 : 150;
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).trimEnd() + '…';
}

function buildCompactRollingSummary(
  olderMessages: Array<{ role: 'user' | 'assistant'; content: string }>
): string {
  if (olderMessages.length === 0) return '';

  // Skip trivial single-word filler turns in older summary
  const meaningful = olderMessages.filter((m) => {
    const trimmed = m.content.trim();
    if (trimmed.length < 4) return false;
    return !isPureCasualGreeting(trimmed);
  });
  const source = meaningful.length > 0 ? meaningful : olderMessages;

  // Keep earliest anchor turn(s) + most recent older turns inside the budget
  const lines = source.map(
    (m) => `${m.role === 'user' ? 'U' : 'J'}: ${condenseMessageForSummary(m.role, m.content)}`
  );

  let result = '';
  // Build from the end of older history backwards up to budget, prepending if space remains
  const keptFromTail: string[] = [];
  let chars = 0;
  const anchor = lines.length > 3 ? lines[0] : '';
  const anchorReserve = anchor ? anchor.length + 12 : 0;

  for (let i = lines.length - 1; i >= (anchor ? 1 : 0); i--) {
    const line = lines[i];
    if (chars + line.length + 1 > MAX_ROLLING_SUMMARY_CHARS - anchorReserve) {
      break;
    }
    keptFromTail.unshift(line);
    chars += line.length + 1;
  }

  if (anchor && keptFromTail.length < lines.length - 1) {
    result = `${anchor}\n…\n${keptFromTail.join('\n')}`;
  } else if (anchor) {
    result = [anchor, ...keptFromTail].join('\n');
  } else {
    result = keptFromTail.join('\n');
  }

  return result.trim();
}

function retrieveRelevantOlderMessages(
  olderMessages: Array<{ role: 'user' | 'assistant'; content: string }>,
  currentMessage: string
): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (olderMessages.length === 0 || !currentMessage.trim() || isPureCasualGreeting(currentMessage)) {
    return [];
  }

  const backRef = hasBackReferenceCue(currentMessage);
  const scored = olderMessages.map((msg, idx) => {
    const rel = scoreSegmentRelevance(currentMessage, msg.content);
    return {
      idx,
      msg,
      score: rel + (backRef && idx >= Math.max(0, olderMessages.length - 6) ? 1.2 : 0),
    };
  });

  const threshold = backRef ? 1.0 : 2.6;
  const top = scored
    .filter((s) => s.score >= threshold)
    .sort((a, b) => b.score - a.score || b.idx - a.idx)
    .slice(0, MAX_RETRIEVED_OLDER)
    .sort((a, b) => a.idx - b.idx);

  return top.map((t) => t.msg);
}

export function assembleConversationContext(options: AssembleContextOptions): PreparedContext {
  const personalityKey = options.personality || 'empathetic_companion';
  const personality = PERSONALITY_PRESETS[personalityKey] || PERSONALITY_PRESETS.empathetic_companion;

  const cleanAboutMe = typeof options.aboutMe === 'string'
    ? options.aboutMe.trim().slice(0, MAX_INSTRUCTION_CHARS)
    : '';
  const cleanBehavior = typeof options.behaviorInstructions === 'string'
    ? options.behaviorInstructions.trim().slice(0, MAX_INSTRUCTION_CHARS)
    : '';

  const trimmedCurrent = typeof options.currentMessage === 'string' ? options.currentMessage.trim() : '';
  const isGreeting = isPureCasualGreeting(trimmedCurrent);

  const rawHistory = Array.isArray(options.history) && options.history.length > 0
    ? options.history
    : Array.isArray(options.recentMessages) && options.recentMessages.length > 0
    ? [...options.recentMessages].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    : [];

  const sourceMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const msg of rawHistory) {
    if ((msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && msg.content.trim()) {
      sourceMessages.push({ role: msg.role, content: msg.content.trim() });
    }
  }

  if (trimmedCurrent) {
    const lastSrc = sourceMessages[sourceMessages.length - 1];
    if (!lastSrc || lastSrc.role !== 'user' || lastSrc.content !== trimmedCurrent) {
      sourceMessages.push({ role: 'user', content: trimmedCurrent });
    }
  }

  const recentUserTurns = sourceMessages
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .slice(-3);

  const relevantAboutMe = selectRelevantAboutMe(cleanAboutMe, trimmedCurrent, recentUserTurns);
  const compactBehavior = compactBehaviorRules(cleanBehavior, isGreeting);

  const combinedPrefs = `${cleanAboutMe}\n${cleanBehavior}`;
  const hasNoEmojiPreference = /(?:no[-_\s]?emojis?|don'?t\s+use\s+emojis?|avoid\s+emojis?|dislikes?\s+emojis?|stop\s+using\s+emojis?|without\s+emojis?)/i.test(
    combinedPrefs
  );

  // Only include tool policy if explicitly permitted AND tool declarations are present
  const toolEntries =
    options.includeTools !== false &&
    Array.isArray(options.availableTools) &&
    options.availableTools.length > 0
      ? options.availableTools
      : [];

  const promptSections: string[] = [];

  if (options.compactLive) {
    promptSections.push(
      `You are ${JEXA_IDENTITY.name} (${JEXA_IDENTITY.creator}), a warm, quick-witted real-time voice companion. ${personality.systemPromptModifier}
Speak naturally in short, fluid spoken sentences with zero markdown, bullets, code fences, or URLs. Answer directly; understand casual speech, slang, typos, and Sierra Leone Krio naturally; be honest when unsure; keep credentials private.`
    );
  } else {
    const modeNote = options.isVoiceMode
      ? 'Modality: Voice — concise spoken sentences under 25 words; no markdown or code blocks.'
      : 'Format: Clean Markdown prose; lists for steps; tables only for structured comparisons; no raw HTML or JSON wrappers.';

    const standaloneNote = options.isStandaloneOnDevice
      ? 'Runtime: On-device Gemini mode without backend web_search or server tools — be transparent if live lookup is needed.'
      : '';

    const coreRules = [
      `You are ${JEXA_IDENTITY.name}, ${JEXA_IDENTITY.tagline} (${JEXA_IDENTITY.creator}).`,
      `Personality (${personality.tone}): ${personality.systemPromptModifier}`,
      `Understand meaning despite typos, incomplete phrasing, slang, or Krio ("wetin", "salone", "light don cam"). Resolve indirect references ("that", "earlier", "before") from history and verified context.`,
      `Answer directly in sentence 1 with zero greetings or filler. Admit uncertainty; never fabricate facts, URLs, files, memories, or tool results. Keep all keys/secrets private.`,
      modeNote,
      standaloneNote,
    ]
      .filter(Boolean)
      .join('\n');

    promptSections.push(coreRules);
  }

  // Only list tool policy when functionDeclarations are actually attached to this request
  if (toolEntries.length > 0 && !options.compactLive) {
    const toolNames = toolEntries.map((t) => t.name).join(', ');
    promptSections.push(
      `[TOOLS: ${toolNames}]
Tool specs are attached as native function calls. Use tools only when genuinely helpful—do not force them on ordinary conversation. Never claim you lack internet when web_search is listed. For live news/prices/weather/uncertain facts use web_search; for URLs use open_link; for codebase checks read key files via code tools and report exact file/line + honest fix. State exact real tool errors without guessing.`
    );
  }

  // Only include Sierra Leone EDSA hint when query/history/location is relevant
  const historyPreview = sourceMessages.slice(-4).map((m) => m.content).join(' ');
  const slContextText = `${trimmedCurrent} ${historyPreview} ${options.userContext?.location || ''}`;
  if (/\b(?:edsa|salone|freetown|sierra\s+leone)\b/i.test(slContextText)) {
    promptSections.push(
      `[REGIONAL NOTE] In Sierra Leone context, EDSA is Electricity Distribution and Supply Authority; never invent outage schedules.`
    );
  }

  if (options.userContext && Object.keys(options.userContext).length > 0 && !isGreeting) {
    const userLines = Object.entries(options.userContext)
      .filter(([_, val]) => Boolean(val))
      .map(([k, v]) => `${k}: ${v}`);
    if (userLines.length > 0) {
      promptSections.push(`[USER] ${userLines.join(' | ')}`);
    }
  }

  if (relevantAboutMe) {
    promptSections.push(`[KNOWN CONTEXT]\n${relevantAboutMe}`);
  }

  if (compactBehavior) {
    promptSections.push(`[BEHAVIOR]\n${compactBehavior}`);
  }

  if (hasNoEmojiPreference) {
    promptSections.push(`[NO EMOJIS] Never output emojis.`);
  }

  // Continuity: compact rolling summary + up to 3 relevant older details + last 10 verbatim messages
  let rollingSummary = '';
  let verbatimMessages = sourceMessages;
  let retrievedOlder: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  if (sourceMessages.length > RECENT_VERBATIM_LIMIT) {
    const splitIdx = sourceMessages.length - RECENT_VERBATIM_LIMIT;
    const older = sourceMessages.slice(0, splitIdx);
    const recent = sourceMessages.slice(splitIdx);

    rollingSummary = buildCompactRollingSummary(older);
    retrievedOlder = retrieveRelevantOlderMessages(older, trimmedCurrent);

    // Prepend any retrieved older turns chronologically before recent verbatim turns (no duplicates)
    const seenRecent = new Set(recent.map((m) => `${m.role}:${m.content}`));
    const uniqueRetrieved = retrievedOlder.filter((m) => !seenRecent.has(`${m.role}:${m.content}`));
    verbatimMessages = [...uniqueRetrieved, ...recent];
  }

  if (rollingSummary && !isGreeting) {
    promptSections.push(`[EARLIER CONTEXT]\n${rollingSummary}`);
  }

  const formattedMessages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> = [];
  for (const msg of verbatimMessages) {
    if (formattedMessages.length > 0 && formattedMessages[formattedMessages.length - 1].role === msg.role) {
      formattedMessages[formattedMessages.length - 1].content += `\n\n${msg.content}`;
    } else {
      formattedMessages.push({ role: msg.role, content: msg.content });
    }
  }

  return {
    systemPrompt: promptSections.join('\n\n'),
    formattedMessages,
    hasNoEmojiPreference,
    contextStats: {
      aboutMeSourceChars: cleanAboutMe.length,
      aboutMeIncludedChars: relevantAboutMe.length,
      behaviorSourceChars: cleanBehavior.length,
      behaviorIncludedChars: compactBehavior.length,
      totalHistoryMessages: sourceMessages.length,
      verbatimMessagesCount: verbatimMessages.length,
      retrievedOlderCount: retrievedOlder.length,
      rollingSummaryChars: rollingSummary.length,
      includedToolsCount: toolEntries.length,
    },
  };
}
