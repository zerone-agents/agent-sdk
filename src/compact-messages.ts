/**
 * Safe, storage-agnostic conversation compaction.
 *
 * This is the public seam for hosts that own transcript persistence. It
 * preserves the recent conversation tail and returns the complete coherent
 * result that callers must persist together.
 */

import type { LLMProvider, NormalizedMessageParam } from './providers/types.js'
import type { SDKCompactMessage } from './types.js'
import {
  compactConversationWithProtectedTail,
  PRUNE_PROTECTED_QUERIES,
  TOOL_PROTECTED_QUERIES,
  type AutoCompactState,
} from './utils/compact.js'

export interface CompactMessagesOptions {
  provider: LLMProvider
  model: string
  messages: NormalizedMessageParam[]
  state: AutoCompactState
  /** Number of recent user queries to preserve verbatim. */
  protectedQueries?: number
  /** Queries within the compaction tail that keep FULL tool_result payloads.
   *  Defaults to TOOL_PROTECTED_QUERIES (2). */
  toolProtectedQueries?: number
  /** Optional context window for benefit checks; omitted preserves manual compaction behavior. */
  contextWindow?: number
}

export interface CompactMessagesResult {
  summary: string
  compacted: boolean
  messages: NormalizedMessageParam[]
  state: AutoCompactState
  /** Sanitized provider error when compaction failed; see SDKCompactMessage.error. */
  error?: string
  /** True when compaction was skipped because it could not materially reduce context. */
  skipped?: boolean
  /** Sanitized reason for a skipped compaction. */
  reason?: string
}

/**
 * Compact in-memory messages while preserving the recent conversation tail.
 *
 * Callers with custom storage must persist `messages` and `state` from the
 * returned result as one coherent update. On failure, the original messages
 * and unchanged token counters are returned with `compacted: false`.
 */
export async function* compactMessagesStream(
  opts: CompactMessagesOptions,
): AsyncGenerator<SDKCompactMessage, CompactMessagesResult> {
  const result = yield* compactConversationWithProtectedTail(
    opts.provider,
    opts.model,
    opts.messages,
    opts.state,
    opts.protectedQueries ?? PRUNE_PROTECTED_QUERIES,
    opts.toolProtectedQueries ?? TOOL_PROTECTED_QUERIES,
    opts.contextWindow,
  )

  if (result.summary.length === 0) {
    return {
      summary: '',
      compacted: false,
      messages: opts.messages,
      state: result.state,
      // #109: sanitized failure reason from the underlying primitive.
      error: result.error,
      ...(result.skipped ? { skipped: true, reason: result.reason } : {}),
    }
  }

  return {
    summary: result.summary,
    compacted: true,
    messages: result.messages,
    state: result.state,
  }
}

/** Non-streaming convenience wrapper for {@link compactMessagesStream}. */
export async function compactMessages(
  opts: CompactMessagesOptions,
): Promise<CompactMessagesResult> {
  const stream = compactMessagesStream(opts)
  while (true) {
    const next = await stream.next()
    if (next.done) return next.value
  }
}
