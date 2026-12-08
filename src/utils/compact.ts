/**
 * Context Compression / Auto-Compaction
 *
 * Summarizes long conversation histories when context window fills up.
 * Three-tier system:
 * 1. Pruning: replace old large tool results with placeholder
 * 2. Auto-compact: triggered when tokens exceed threshold
 * 3. Micro-compact: cache-aware per-request optimization
 */

import type { LLMProvider } from '../providers/types.js'
import type { NormalizedMessageParam } from '../providers/types.js'
import type { SDKCompactMessage } from '../types.js'
import {
  AUTOCOMPACT_BUFFER_MAX_TOKENS,
  AUTOCOMPACT_BUFFER_WINDOW_RATIO,
  estimateMessagesTokens,
  getAutoCompactThreshold,
} from './tokens.js'
import { isUserQuery } from './session-queries.js'
import { normalizeCaughtError } from './diagnostics.js'
import { truncateHeadPairSafe, truncateText } from './messages.js'

export const PRUNE_PROTECTED_QUERIES = 4

/** Recent queries that keep full tool_result payloads at compaction time
 *  (nested inside the protectedQueries-wide verbatim tail; see spec v4 §4). */
export const TOOL_PROTECTED_QUERIES = 2
export const PRUNE_THRESHOLD_CHARS = 20_000

/**
 * Tool names whose results should never be truncated or pruned.
 * Skill instructions must persist in full for the duration of the conversation.
 */
export const PROTECTED_TOOL_NAMES = new Set<string>(['Skill'])

/**
 * Start index of the protected window = the index of the `queries`-th-from-last
 * real query start — counted with the SHARED isUserQuery (imported from
 * session-queries: pure tool_result wrappers do NOT count; a pending user
 * query DOES (accepted variance, spec v4 §4); a MIXED [text, tool_result]
 * message DOES count as a query start, spec v4.2 §1.1). Protected range
 * is [boundary, length); clearable is [0, boundary). PRECEDENCE (spec v4.1 §1):
 * the `!Number.isInteger(queries) || queries <= 0` check runs FIRST — 0 (or
 * any non-integer, #92) means fully clearable even when the
 * window has no real queries; only then does no-queries/queries >= count → 0
 * (everything protected) apply. Shared by pruneMessages and the compaction
 * window so all "last N queries" decisions agree on the same range semantics
 * (P0 fix).
 */
function computeProtectedBoundary(
  messages: NormalizedMessageParam[],
  queries: number,
): number {
  // #92: non-integer queries are a programmer error — fail-open to
  // no-protection (boundary = length ⇒ over-clear to the sentinel, no data
  // loss), matching the queries <= 0 semantics below.
  if (!Number.isInteger(queries) || queries <= 0) return messages.length
  const queryStarts: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (isUserQuery(messages[i])) queryStarts.push(i)
  }
  if (queryStarts.length === 0 || queries >= queryStarts.length) return 0
  return queryStarts[queryStarts.length - queries]
}

/**
 * Build a lookup map from tool_use_id → tool_name by scanning
 * assistant messages for tool_use blocks.
 */
function buildToolNameMap(messages: NormalizedMessageParam[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'tool_use' && block.id && block.name) {
          map.set(block.id, block.name)
        }
      }
    }
  }
  return map
}

export interface AutoCompactState {
  compacted: boolean
  turnCounter: number
  consecutiveFailures: number
  lastInputTokens: number
  lastOutputTokens: number
}

export function createAutoCompactState(): AutoCompactState {
  return {
    compacted: false,
    turnCounter: 0,
    consecutiveFailures: 0,
    lastInputTokens: 0,
    lastOutputTokens: 0,
  }
}

export function shouldAutoCompact(
  state: AutoCompactState,
  model: string,
  contextWindow?: number,
): boolean {
  if (state.consecutiveFailures >= 3) return false
  if (state.lastInputTokens <= 0) return false

  const threshold = getAutoCompactThreshold(model, contextWindow)
  const conversationTokens = state.lastInputTokens + state.lastOutputTokens

  return conversationTokens >= threshold
}

/** Estimate the same post-micro-compaction shape that the provider will receive. */
function estimateCompactionTokens(messages: NormalizedMessageParam[]): number {
  return estimateMessagesTokens(microCompactMessages(messages))
}

/**
 * Compact conversation by summarizing with the LLM.
 *
 * Sends the entire conversation to the LLM for summarization,
 * then replaces the history with a compact summary.
 */
const COMPACT_SYSTEM_PROMPT = `You are a conversation summarizer. When constructing the summary, stick to this template:

## Goal
[What goal(s) is the user trying to accomplish?]

## Instructions
- [What important instructions did the user give you that are relevant]
- [If there is a plan or spec, include information about it so next agent can continue using it]

## Discoveries
[What notable things were learned during this conversation that would be useful for the next agent to know when continuing the work]

## Accomplished
[What work has been completed, what work is still in progress, and what work is left?]

## Relevant files / directories
[Construct a structured list of relevant files that have been read, edited, or created that pertain to the task at hand. If all the files in a directory are relevant, include the path to the directory.]

The summary should allow the conversation to continue seamlessly.`

function buildCompactedMessages(summary: string): NormalizedMessageParam[] {
  // Both halves of the synthetic summary pair share ONE compaction timestamp
  // (issue #54): they represent a single logical event — the compaction.
  const compactedAt = new Date().toISOString()
  return [
    {
      role: 'user',
      id: crypto.randomUUID(),
      timestamp: compactedAt,
      content: `[Previous conversation summary]\n\n${summary}\n\n[End of summary - conversation continues below]`,
    },
    {
      role: 'assistant',
      id: crypto.randomUUID(),
      timestamp: compactedAt,
      content: 'I understand the context from the previous conversation. I\'ll continue from where we left off.',
    },
  ]
}

export interface CompactResult {
  compactedMessages: NormalizedMessageParam[]
  summary: string
  state: AutoCompactState
  /** Sanitized provider error when compaction failed; see SDKCompactMessage.error. */
  error?: string
  /** True when compaction was skipped because it could not materially reduce context. */
  skipped?: boolean
  /** Sanitized reason for a skipped compaction. */
  reason?: string
}

/** #109: cap for the sanitized compaction error string. */
const COMPACT_ERROR_MAX_LENGTH = 500

/**
 * #109: sanitize a caught value into a bounded, host-displayable error
 * string. Reuses normalizeCaughtError (Error → message; anything else →
 * String()), then trims and caps so a hostile or oversized provider response
 * cannot flood the event stream. An empty result falls back to a stable
 * constant so a failed compaction ALWAYS carries a non-empty error.
 */
function sanitizeCompactionError(err: unknown): string {
  // Pair-safe head cap (issue #133): never end on a split surrogate.
  const message = truncateHeadPairSafe(normalizeCaughtError(err).message.trim(), COMPACT_ERROR_MAX_LENGTH)
  return message.length > 0 ? message : 'compaction provider call failed'
}

/**
 * INTERNAL all-input compaction primitive.
 *
 * Semantics to be aware of before calling:
 * - Summarizes EVERY message supplied to it. It does NOT preserve a recent
 *   message tail on its own — passing a complete transcript here replaces the
 *   whole conversation with the synthetic summary pair. To keep recent queries
 *   verbatim, route it through the protected-tail wrapper. Public callers use
 *   `compactMessagesStream()` or the session-level `compactSessionStream()`.
 * - Does NOT persist anything. Callers own persistence and must write the
 *   complete `CompactResult` — `compactedMessages`, `summary`, AND `state`
 *   (including the reset `lastInputTokens`/`lastOutputTokens`) — as one
 *   coherent update. Persisting messages without the token counters causes
 *   an immediate repeated compaction on the next resume.
 *
 * This function is intentionally not exported from the package root. Public
 * callers should use `compactMessagesStream()` for custom storage or
 * `compactSessionStream()` for SDK-managed sessions.
 */
export async function* compactConversationStream(
  provider: LLMProvider,
  model: string,
  messages: NormalizedMessageParam[],
  state: AutoCompactState,
  debug?: boolean,
  validateSummary?: (
    summary: string,
    compactedMessages: NormalizedMessageParam[],
  ) => { accepted: boolean; reason?: string },
): AsyncGenerator<SDKCompactMessage, CompactResult> {
  yield { type: 'compact', phase: 'start' }

  try {
    const strippedMessages = stripImagesFromMessages(messages)
    const compactionPrompt = buildCompactionPrompt(strippedMessages)
    const requestParams = {
      model,
      maxTokens: 8192,
      system: COMPACT_SYSTEM_PROMPT,
      messages: [{ role: 'user' as const, content: compactionPrompt }],
    }

    if (debug) {
      yield {
        type: 'compact' as const,
        phase: 'progress' as const,
        text: `\n[DEBUG] === COMPACT INPUT ===\n[DEBUG] System prompt:\n${COMPACT_SYSTEM_PROMPT}\n[DEBUG] Messages count: ${messages.length}\n[DEBUG] Compaction prompt length: ${compactionPrompt.length.toLocaleString()} chars\n[DEBUG] === COMPACT PROMPT START ===\n${compactionPrompt}\n[DEBUG] === COMPACT PROMPT END ===\n`,
      }
    }

    let summary = ''

    if (provider.createMessageStream) {
      for await (const chunk of provider.createMessageStream(requestParams)) {
        if (chunk.type === 'text' && chunk.delta) {
          summary += chunk.delta
          yield { type: 'compact', phase: 'progress', text: chunk.delta }
        }
      }
    } else {
      const response = await provider.createMessage(requestParams)
      summary = response.content
        .filter((b) => b.type === 'text')
        .map((b) => (b as { type: 'text'; text: string }).text)
        .join('\n')
    }

    const compactedMessages = buildCompactedMessages(summary)
    const decision = validateSummary?.(summary, compactedMessages)
    if (decision && !decision.accepted) {
      const reason = decision.reason ?? 'compaction would not materially reduce context'
      yield { type: 'compact', phase: 'end', summary: '', skipped: true, reason }
      return {
        compactedMessages: messages,
        summary: '',
        state,
        skipped: true,
        reason,
      }
    }

    yield { type: 'compact', phase: 'end', summary }

    return {
      compactedMessages,
      summary,
      state: {
        compacted: true,
        turnCounter: state.turnCounter,
        consecutiveFailures: 0,
        lastInputTokens: 0,
        lastOutputTokens: 0,
      },
    }
  } catch (err) {
    // #109: graceful-degradation contract unchanged (no throw) — but the
    // sanitized reason now rides the terminal end event and the result so
    // hosts can surface actionable errors (rate limit, reset time, ...).
    const error = sanitizeCompactionError(err)
    yield { type: 'compact', phase: 'end', summary: '', error }
    return {
      compactedMessages: messages as NormalizedMessageParam[],
      summary: '',
      state: {
        ...state,
        consecutiveFailures: state.consecutiveFailures + 1,
      },
      error,
    }
  }
}

export async function compactConversation(
  provider: LLMProvider,
  model: string,
  messages: any[],
  state: AutoCompactState,
): Promise<CompactResult> {
  try {
    const strippedMessages = stripImagesFromMessages(messages)
    const compactionPrompt = buildCompactionPrompt(strippedMessages)

    const response = await provider.createMessage({
      model,
      maxTokens: 8192,
      system: COMPACT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: compactionPrompt }],
    })

    const summary = response.content
      .filter((b) => b.type === 'text')
      .map((b) => (b as { type: 'text'; text: string }).text)
      .join('\n')

    return {
      compactedMessages: buildCompactedMessages(summary),
      summary,
      state: {
        compacted: true,
        turnCounter: state.turnCounter,
        consecutiveFailures: 0,
        lastInputTokens: 0,
        lastOutputTokens: 0,
      },
    }
  } catch (err) {
    return {
      compactedMessages: messages,
      summary: '',
      state: {
        ...state,
        consecutiveFailures: state.consecutiveFailures + 1,
      },
      error: sanitizeCompactionError(err),
    }
  }
}

/**
 * Compact a conversation while protecting the most recent queries.
 *
 * Splits the conversation into a "head" (summarized) and a "tail" (kept
 * verbatim). The last message and the most recent PRUNE_PROTECTED_QUERIES user
 * queries are protected; everything before that is summarized via
 * compactConversationStream. Reassembles [summary, ...tail, lastMessage].
 * The split boundary is the SHARED computeProtectedBoundary primitive (single
 * truth, spec v4.4 §4). A cutoff of 0 means the history is fully protected
 * (no real user query, or protectedQueries >= query count): nothing is
 * summarizable, so the provider is NOT called and the input array comes back
 * unchanged — same contract shape as the <2 / failure identity paths.
 *
 * Used by both auto-compaction and manual `compact()` triggers so that both
 * paths share identical behavior.
 */
export async function* compactConversationWithProtectedTail(
  provider: LLMProvider,
  model: string,
  messages: NormalizedMessageParam[],
  state: AutoCompactState,
  protectedQueries: number = PRUNE_PROTECTED_QUERIES,
  toolProtectedQueries: number = TOOL_PROTECTED_QUERIES,
  contextWindow?: number,
): AsyncGenerator<SDKCompactMessage, {
  messages: NormalizedMessageParam[]
  state: AutoCompactState
  summary: string
  /** #109: sanitized failure reason propagated from the primitive. */
  error?: string
  /** True when compaction was skipped because it could not materially reduce context. */
  skipped?: boolean
  /** Sanitized reason for a skipped compaction. */
  reason?: string
}> {
  // Nothing meaningful to compact.
  if (messages.length < 2) {
    return { messages: [...messages], state, summary: '' }
  }

  const lastMsg = messages[messages.length - 1]
  const historyMsgs = messages.slice(0, -1)

  // 唯一边界真值；cutoff===0 即全保护（无真实 query，或 protectedQueries>=query 数）
  // → 无可摘要内容：不调 provider，原样恒等返回（与 <2/失败契约同形）。
  const cutoffIndex = computeProtectedBoundary(historyMsgs, protectedQueries)
  if (cutoffIndex === 0) return { messages, state, summary: '' }
  const headMsgs = historyMsgs.slice(0, cutoffIndex)
  const tailMsgs = historyMsgs.slice(cutoffIndex)

  // Success → prune ONLY the recent window [...tail, lastMsg] (the leading
  // summary pair is excluded so it cannot consume a protected slot; lastMsg IS
  // included — a pending user query legitimately occupies a slot, spec v4 §4).
  const prunedRecent = pruneForCompaction([
    ...tailMsgs,
    lastMsg,
  ], toolProtectedQueries)

  // The engine's auto-compaction path always supplies an effective window
  // (explicit override or model default). Manual compaction leaves this
  // undefined and retains its historical behavior.
  const threshold = contextWindow === undefined
    ? undefined
    : getAutoCompactThreshold(model, contextWindow)
  const buffer = contextWindow === undefined
    ? 0
    : Math.min(AUTOCOMPACT_BUFFER_MAX_TOKENS, contextWindow / AUTOCOMPACT_BUFFER_WINDOW_RATIO)
  const beforeTokens = threshold === undefined ? 0 : estimateCompactionTokens(messages)
  const retainedTokens = threshold === undefined ? 0 : estimateCompactionTokens(prunedRecent)

  // Pre-check (#187): if the retained tail alone is already over budget and
  // the summarizable head cannot provide material relief, do not spend a
  // summary request that would immediately trigger the same attempt again.
  if (threshold !== undefined && retainedTokens >= threshold && beforeTokens - retainedTokens < buffer) {
    const reason = `Auto-compaction skipped: protected tail retains ~${retainedTokens} tokens (threshold ${threshold}); summarizing the head would not materially reduce context.`
    yield { type: 'compact', phase: 'start' }
    yield { type: 'compact', phase: 'end', summary: '', skipped: true, reason }
    return { messages, state, summary: '', skipped: true, reason }
  }

  const validateSummary = threshold === undefined
    ? undefined
    : (_summary: string, compactedHead: NormalizedMessageParam[]) => {
        const afterTokens = estimateCompactionTokens([...compactedHead, ...prunedRecent])
        const reduced = beforeTokens - afterTokens
        if (reduced <= 0 || (afterTokens >= threshold && reduced < buffer)) {
          return {
            accepted: false,
            reason: `Auto-compaction skipped: summary would not materially reduce context (${beforeTokens} -> ${afterTokens} tokens, threshold ${threshold}).`,
          }
        }
        return { accepted: true }
      }

  // `yield*` delegation (review #47 round 2): cancellation from the public
  // stream propagates through to compactConversationStream and onward to the
  // provider's createMessageStream generator (its finally blocks run).
  const result: CompactResult = yield* compactConversationStream(
    provider,
    model,
    headMsgs,
    state,
    undefined,
    validateSummary,
  )

  // Failure / empty summary → return the caller's array UNCHANGED (identity,
  // never re-assembled, never pruned) — compaction failure contract.
  if (result.summary.length === 0) {
    // #109: propagate the sanitized failure reason; undefined when the empty
    // summary came from a successful-but-empty provider response.
    return {
      messages,
      state: result.state,
      summary: '',
      error: result.error,
      ...(result.skipped ? { skipped: true, reason: result.reason } : {}),
    }
  }

  return {
    messages: [
      ...(result.compactedMessages as NormalizedMessageParam[]),
      ...prunedRecent,
    ],
    state: result.state,
    summary: result.summary,
  }
}

/**
 * Strip images from messages for compaction safety.
 */
function stripImagesFromMessages(
  messages: NormalizedMessageParam[],
): NormalizedMessageParam[] {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') return msg

    const filtered = msg.content.filter((block) => {
      return block.type !== 'image'
    })

    return { ...msg, content: filtered.length > 0 ? filtered : '[content removed for compaction]' }
  })
}

/**
 * Truncate long text keeping both head and tail (middle elided).
 * Surrogate-safe via truncateText (issue #133).
 */
function truncateHeadTail(text: string, max: number): string {
  return truncateText(text, max)
}

/**
 * Build compaction prompt from messages.
 */
function buildCompactionPrompt(messages: NormalizedMessageParam[]): string {
  const parts: string[] = ['Please summarize this conversation:\n']

  for (const msg of messages) {
    const role = msg.role === 'user' ? 'User' : 'Assistant'

    if (typeof msg.content === 'string') {
      parts.push(`${role}: ${truncateHeadTail(msg.content, 5000)}`)
    } else if (Array.isArray(msg.content)) {
      const texts: string[] = []
      for (const block of msg.content) {
        if (block.type === 'text') {
          texts.push(truncateHeadTail(block.text, 5000))
        } else if (block.type === 'tool_use') {
          const input = truncateHeadTail(JSON.stringify(block.input ?? {}), 1000)
          texts.push(`[Tool: ${block.name} ${input}]`)
        } else if (block.type === 'tool_result') {
          const content = typeof block.content === 'string'
            ? truncateHeadTail(block.content, 5000)
            : '[tool result]'
          texts.push(`[Tool Result: ${content}]`)
        }
      }
      if (texts.length > 0) {
        parts.push(`${role}: ${texts.join('\n')}`)
      }
    }
  }

  return parts.join('\n\n')
}

/**
 * In-place: clears oversized tool_result payloads OUTSIDE the protected window
 * (the last `protectedQueries` real queries, by RANGE via
 * computeProtectedBoundary — P0 fix: the previous index-set check could never
 * match tool_result wrapper messages, so nothing was ever protected).
 * Public contract unchanged (void + mutates input). Preserves tool_use blocks,
 * pairing, and Skill results. Default = PRUNE_PROTECTED_QUERIES.
 */
// `any[]` is the published package-root signature since v2.0.0 — kept for
// back-compat; narrowing it would break existing external callers.
export function pruneMessages(
  messages: any[],
  protectedQueries: number = PRUNE_PROTECTED_QUERIES,
): void {
  const boundary = computeProtectedBoundary(messages, protectedQueries)
  const toolNameMap = buildToolNameMap(messages)
  for (let i = 0; i < messages.length; i++) {
    if (i >= boundary) continue // protected range [boundary, length): skip wholesale
    const msg = messages[i]
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (
        block.type === 'tool_result' &&
        typeof block.content === 'string' &&
        block.content.length > PRUNE_THRESHOLD_CHARS
      ) {
        const toolName = toolNameMap.get(block.tool_use_id)
        if (toolName && PROTECTED_TOOL_NAMES.has(toolName)) continue
        block.content = '[Old tool result content cleared]'
      }
    }
  }
}

/**
 * Immutable wrapper used ONLY by the compaction path: clones the window one
 * level deep (message spread + per-block spread — pruneMessages writes only
 * block.content, so one level suffices), then DELEGATES to the public
 * in-place pruneMessages on the clone. The clearing algorithm exists only in
 * pruneMessages (spec v4.1 §3: no duplicated guardrails). Never mutates the
 * caller's objects — the failure contract requires byte-for-byte identical
 * inputs, and the success path shares tail/lastMsg references with the caller.
 * Module-internal (not re-exported at root). Clone depth is pinned by the
 * "caller objects untouched" test: a too-shallow clone would mutate caller
 * blocks and turn it red.
 */
function pruneForCompaction(
  messages: NormalizedMessageParam[],
  protectedQueries: number,
): NormalizedMessageParam[] {
  const cloned: NormalizedMessageParam[] = messages.map((msg) =>
    Array.isArray(msg.content)
      ? { ...msg, content: msg.content.map((block) => ({ ...block })) }
      : msg,
  )
  pruneMessages(cloned, protectedQueries)
  return cloned
}

/**
 * #92 note: `messages: any[]` is deliberately kept — this is a published
 * package-root signature (see PR-A audit: index.ts exports it); narrowing
 * the param would break external callers. The internal helpers above are
 * the tightened ones.
 */
export function microCompactMessages(
  messages: any[],
  maxToolResultChars: number = 50000,
): any[] {
  const toolNameMap = buildToolNameMap(messages)

  return messages.map((msg: any) => {
    if (typeof msg.content === 'string') return msg
    if (!Array.isArray(msg.content)) return msg

    const content = (msg.content as any[]).map((block: any) => {
      if (block.type === 'tool_result' && typeof block.content === 'string') {
        if (block.content.length > maxToolResultChars) {
          const toolName = toolNameMap.get(block.tool_use_id)
          if (toolName && PROTECTED_TOOL_NAMES.has(toolName)) return block

          return {
            ...block,
            // Pair-safe head/tail truncation (issue #133).
            content: truncateText(block.content, maxToolResultChars),
          }
        }
      }
      return block
    })

    return { ...msg, content }
  })
}
