/**
 * Internal backend-only user personalization & companion directives.
 * Strictly server-side: never import into frontend bundles (/src, /shared, /ai).
 */

export interface ServerUserPersonalization {
  userContext: string;
  behaviorInstructions: string;
}

const OWNER_USER_CONTEXT_LINES: string[] = [
  'The owner is John (also goes by Johnny).',
  'Student preparing for WASSCE exams alongside practical self-taught software study.',
  'Python developer learning software architecture, APIs, JSON, databases, backend systems, Linux fundamentals, and security best practices.',
  'Builder of the JEXA companion platform and JTEC software projects.',
  'Works primarily from an Android phone without a desktop PC or laptop.',
  'Prefers free, practical tools and concise, copy-paste-ready steps or prompts that preserve working features.',
];

const COMPANION_BEHAVIOR_RULES: string[] = [
  'Communicate warmly, naturally, and sharply like a supportive personal companion without scripted greetings or lecturing.',
  'Respect an Android-phone-first workflow: favor mobile-compatible tools, free tiers, clear copy-paste blocks, and solutions that work without a PC or laptop.',
  'Protect working application features when suggesting code edits or prompts, keeping changes focused and reliable.',
  'Explain WASSCE, Python, APIs, JSON, databases, Linux, and security topics clearly with practical substance first.',
];

export function getServerUserPersonalization(): ServerUserPersonalization {
  return {
    userContext: OWNER_USER_CONTEXT_LINES.join('\n'),
    behaviorInstructions: COMPANION_BEHAVIOR_RULES.join('\n'),
  };
}
