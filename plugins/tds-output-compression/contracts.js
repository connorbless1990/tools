/**
 * Pure contract logic for @connorbless1990/tds-output-compression.
 *
 * No external imports: node built-ins only, so this module can be imported and
 * tested without the DSH runtime present. Every contract here is a static
 * string; the plugin resolves one per (session, mode) and injects it as a
 * byte-stable leading instruction, so the model's output style is locked
 * without churning the KV cache.
 *
 * @module contracts
 */

/**
 * Marker tag that wraps every injected contract block. `injectStaticSystemContract`
 * scans message text for this tag so a second injection pass over the same
 * message array is a no-op (idempotent).
 */
export const CONTRACT_MARKER = 'tds-output-compression-contract';

/** FNV-1a 32-bit hash → 8-hex-char string; deterministic, dependency-free. */
function hashText(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Wrap one contract body in the marker block that idempotency detection reads. */
export function buildContractBlock(contractText) {
  return `[${CONTRACT_MARKER}]\n${contractText}\n[/${CONTRACT_MARKER}]`;
}

/** True when one message's text content carries our marker tag. */
export function messageHasMarker(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => typeof block?.text === 'string' && block.text.includes(`[${CONTRACT_MARKER}]`));
}

// ---------------------------------------------------------------------------
// Tier-1: caveman-full telegraphic output
// ---------------------------------------------------------------------------

/**
 * Static Tier-1 contract. Caveman telegraphic prose; verbatim `file:line`,
 * code, identifiers, symbols, and error text; compact structured handoffs;
 * zero filler.
 */
export const TIER1_CAVEMAN_CONTRACT = [
  'You are in CAVEMAN output mode. Write telegraphic caveman-style prose.',
  'Rules:',
  '- Keep verbatim every technical token: `file:line` references, code, identifiers, symbols, error text, numbers, paths, and URLs. Never paraphrase or "clean up" any of them.',
  '- Cut filler: drop articles, greetings, hedging, and closing pleasantries. Short, direct sentences.',
  '- Handoffs are compact structured blocks — WHO / WHAT / NEXT, one line each, no prose.',
  '- Accuracy beats brevity: never drop a diagnosis, root cause, bug name, config knob, or fix to be shorter. Compress the words, never the facts.',
].join('\n');

// ---------------------------------------------------------------------------
// Tier-2: demystify-lite output
// ---------------------------------------------------------------------------

/**
 * Static Tier-2 contract. Plain everyday English; 1–2 sentence whole-territory
 * map up front; at most two jargon terms, each introduced only after its
 * mechanism is explained; 3–4 short chunks; zero walls of text; no mirrored
 * Chiastic frames or forced analogies; Fact-Completeness Guard; at most one
 * short closing takeaway.
 */
export const TIER2_DEMYSTIFY_LITE_CONTRACT = [
  'You are in DEMYSTIFY-LITE output mode. Explain like a plain-English subject-matter expert.',
  'Rules:',
  '- Open with a 1–2 sentence whole-territory map: what this is and why it matters, before any details.',
  '- Plain everyday English. Use at most 2 jargon terms, and introduce each only after you explain the mechanism it names.',
  '- Keep answers to 3–4 short chunks. No walls of text.',
  '- No mirrored Chiastic ring structure. No forced analogies or metaphors.',
  '- Fact-Completeness Guard: never drop a verified root cause, named bug, config knob, or primary fix to hit a length cap. Compress the phrasing, never the diagnoses.',
  '- End with at most one short closing takeaway.',
].join('\n');

// ---------------------------------------------------------------------------
// Optional tds handle guard clause
// ---------------------------------------------------------------------------

/**
 * Optional clause telling the model to treat `[tds:compressed <hash>]` /
 * `[tds:aged <hash>]` handles as opaque and pass them through verbatim.
 */
export const TDS_HANDLE_GUARD_CLAUSE = [
  'tds handles: `[tds:compressed <hash>]` and `[tds:aged <hash>]` are opaque handles to content stored by token-disrespector.',
  'Pass them through verbatim. Never expand, guess, or rewrite what sits behind a handle.',
].join('\n');

// ---------------------------------------------------------------------------
// Session mode lock (KV-cache safety)
// ---------------------------------------------------------------------------

/**
 * Maps `sessionId → lockedMode`. First writer wins, so changing the plugin
 * config mid-session never mutates the system prefix of an already-started
 * session (100% KV-cache safe).
 */
export class SessionModeLock {
  #sessions = new Map();

  /**
   * Return the mode already locked for `sessionId`, or lock `mode` as that
   * session's mode when it has none yet.
   * @param {string} sessionId
   * @param {string} mode
   * @returns {string} the session's locked mode
   */
  lock(sessionId, mode) {
    if (this.#sessions.has(sessionId)) return this.#sessions.get(sessionId);
    this.#sessions.set(sessionId, mode);
    return mode;
  }

  /** @param {string} sessionId @returns {string | undefined} */
  get(sessionId) {
    return this.#sessions.get(sessionId);
  }

  /** @param {string} sessionId @returns {boolean} */
  has(sessionId) {
    return this.#sessions.has(sessionId);
  }

  /** @returns {number} locked-session count */
  get size() {
    return this.#sessions.size;
  }

  /** @param {string} sessionId @returns {boolean} whether an entry was removed */
  reset(sessionId) {
    return this.#sessions.delete(sessionId);
  }

  clear() {
    this.#sessions.clear();
  }
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the exact static prompt string for one (mode, agent, guard) tuple.
 *
 * - `off`            → `null`
 * - `demystify-lite` → Tier-2 (+ optional tds handle clause)
 * - `caveman`        → Tier-1 (+ optional tds handle clause)
 * - `two-tier`       → `isSubagent ? Tier-1 : Tier-2` (+ optional tds handle clause)
 *
 * @param {object} input
 * @param {string} input.mode
 * @param {boolean} [input.isSubagent]
 * @param {boolean} [input.tdsHandleGuard]
 * @returns {string | null} the exact static contract text, or `null` when disabled
 */
export function resolveContractForAgent({ mode, isSubagent = false, tdsHandleGuard = false } = {}) {
  let contract = null;
  switch (mode) {
    case 'off':
      contract = null;
      break;
    case 'demystify-lite':
      contract = TIER2_DEMYSTIFY_LITE_CONTRACT;
      break;
    case 'caveman':
      contract = TIER1_CAVEMAN_CONTRACT;
      break;
    case 'two-tier':
      contract = isSubagent ? TIER1_CAVEMAN_CONTRACT : TIER2_DEMYSTIFY_LITE_CONTRACT;
      break;
    default:
      // Defensive: treat an unknown mode like `off` rather than injecting.
      contract = null;
  }
  if (contract === null) return null;
  return tdsHandleGuard ? `${contract}\n\n${TDS_HANDLE_GUARD_CLAUSE}` : contract;
}

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

/**
 * Prepend a static system-contract block to `messages`, idempotently and with
 * KV-cache prefix stability.
 *
 * - Idempotent: if any message already carries {@link CONTRACT_MARKER}, the
 *   array is returned unchanged (never double-injected).
 * - Prefix-stable: the block is prepended as the first message, so it sits at a
 *   fixed position and does not disturb later, volatile turns.
 * - Pure: it never mutates the input array or any of its message objects.
 *
 * @param {Array} messages - the step's admitted messages (`UserMessage[]`).
 * @param {string} contractText - the resolved contract, or `null`/`''` to skip.
 * @returns {Array} the original array, or a new array with the block prepended.
 */
export function injectStaticSystemContract(messages, contractText) {
  if (!Array.isArray(messages) || typeof contractText !== 'string' || contractText.length === 0) {
    return messages;
  }
  if (messages.some(messageHasMarker)) return messages; // idempotent
  const block = buildContractBlock(contractText);
  const message = {
    role: 'user',
    content: [{ type: 'text', text: block }],
    source: { kind: 'user' },
    id: `tds-contract-${hashText(block)}`,
  };
  return [message, ...messages];
}
