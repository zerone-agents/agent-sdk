/**
 * QueryEngine - Core agentic loop
 *
 * Manages the full conversation lifecycle:
 * 1. Take user prompt
 * 2. Build system prompt with context (git status, project context, tools)
 * 3. Call LLM API with tools (via provider abstraction)
 * 4. Stream response
 * 5. Execute tool calls (concurrent for read-only, serial for mutations)
 * 6. Send results back, repeat until done
 * 7. Auto-compact when context exceeds threshold
 * 8. Retry with exponential backoff on transient errors
 */

export const DEFAULT_MAX_TOKENS = 64 * 1024
export const MAX_TOKENS_NON_STREAMING = 16 * 1024

import type {
  SDKMessage,
  SDKCompactMessage,
  SDKRetryMessage,
  QueryEngineConfig,
  ToolDefinition,
  TokenUsage,
  ThinkingConfig,
  EngineSnapshot,
  AgentInput,
  SDKImageStripChange,
} from './types.js'
import type {
  LLMProvider,
  CreateMessageResponse,
  NormalizedMessageParam,
  NormalizedTool,
} from './providers/types.js'
import {
  estimateCost,
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  getContextWindowSize,
} from './utils/tokens.js'
import { enforceBodySizeLimit } from './utils/body-size.js'
import { countSessionQueries, truncateToLastNQueries } from './utils/session-queries.js'
import {
  shouldAutoCompact,
  compactConversation,
  microCompactMessages,
  pruneMessages,
  createAutoCompactState,
  type AutoCompactState,
} from './utils/compact.js'
import { compactMessagesStream } from './compact-messages.js'
import {
  withRetry,
  isPromptTooLongError,
  withStreamRetry,
  classifyError as classifyStreamError,
  getStreamRetryDelay,
  DEFAULT_MAX_STREAM_RETRIES,
} from './utils/retry.js'
import type { RetryEvent } from './utils/retry.js'
import { normalizeMessagesForAPI } from './utils/messages.js'
import type { ToolInputFormatError } from './utils/tool-input.js'
import type { HookRegistry, HookInput, HookOutput } from './hooks.js'
import {
  buildSystemPromptParts,
  renderSystemPrompt,
} from './engine/prompt-builder.js'
import { buildResponseFromChunks } from './engine/stream-parser.js'
import type { ToolUseBlock } from './engine/tool-executor.js'
import { executeTools as executeToolsFn } from './engine/tool-executor.js'
import { formatTodosReminder, hasActiveTodos } from './tools/todowrite.js'
import { createLogger, type Logger } from './utils/logger.js'
import { adaptToDiagnosticsSink, type DiagnosticsSink } from './utils/diagnostics.js'
import type { SessionStore } from './store/session-store.js'
import type { WriteCoordinator } from './store/coordinator.js'
import type { TodoInfo } from './types.js'
import { formatDurationMs, formatInputPreview, createTimer } from './utils/helpers.js'


// ============================================================================
// Tool format conversion
// ============================================================================

/** Convert a ToolDefinition to the normalized provider tool format. */
function toProviderTool(tool: ToolDefinition): NormalizedTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }
}

// ============================================================================
// QueryEngine
// ============================================================================

/**
 * Apply an image-strip plan (from {@link enforceBodySizeLimit}) to original
 * engine history, matched by BLOCK OBJECT IDENTITY.
 *
 * The API-boundary pipeline (normalizeMessagesForAPI → microCompactMessages →
 * enforceBodySizeLimit) passes image blocks through by reference, so each
 * stripped block in the plan is the very same object that lives in exactly
 * one history message. Replacing it there preserves the message's
 * id/timestamp/_snapshot/rawUsage regardless of whether normalization merged
 * same-role messages or dropped orphaned tool results (#54 re-review).
 *
 * The containing message is replaced with `{ ...msg, content }` (new content
 * array) rather than mutated in place, mirroring the write-back style used
 * elsewhere; history length and structure never change.
 */
function applyImageStripPlan(
  messages: NormalizedMessageParam[],
  plan: Array<{ target: any; replacement: any }>,
): SDKImageStripChange[] {
  const changes: SDKImageStripChange[] = []
  for (const { target, replacement } of plan) {
    for (let mi = 0; mi < messages.length; mi++) {
      const msg = messages[mi]
      if (!Array.isArray(msg.content)) continue
      let content = msg.content as any[]
      let changePosition: Pick<SDKImageStripChange, 'blockIndex' | 'subIndex'> | undefined

      for (let bi = 0; bi < content.length; bi++) {
        const block = content[bi]
        if (block === target) {
          content = [...content.slice(0, bi), replacement, ...content.slice(bi + 1)]
          changePosition = { blockIndex: bi }
          break
        }
        // Nested image inside a tool_result content array
        if (block?.type === 'tool_result' && Array.isArray(block.content)) {
          const si = block.content.indexOf(target)
          if (si !== -1) {
            const newBlock = {
              ...block,
              content: [...block.content.slice(0, si), replacement, ...block.content.slice(si + 1)],
            }
            content = [...content.slice(0, bi), newBlock, ...content.slice(bi + 1)]
            changePosition = { blockIndex: bi, subIndex: si }
            break
          }
        }
      }

      if (changePosition !== undefined) {
        // A block object lives in exactly one message — stop after applying.
        messages[mi] = { ...msg, content }
        const messageId = (msg as { id?: string }).id
        if (messageId !== undefined) {
          changes.push({
            messageId,
            ...changePosition,
            replacement: replacement as SDKImageStripChange['replacement'],
          })
        }
        break
      }
    }
  }
  return changes
}

/**
 * #149: normalize the provider-seam usage into the event TokenUsage form.
 * Extended spread: keeps every existing runtime key (including the undeclared
 * `rawUsage`) and makes the snake authoritative field + camel deprecated alias
 * always equal. Fully undefined-tolerant: external JS providers may violate
 * the contract and a silent undefined must never become a throw.
 *
 * NB: this is the ONLY write point of the deprecated `totalInputTokens` alias
 * (the assistant-event yield in `submitMessage`) — the alias is written unconditionally with the
 * same value as the snake field; the "absent = not reported" doc rule applies
 * to the `cache_*` dimensions, not to this alias. Contract: see
 * `TokenUsage.totalInputTokens` in types.ts.
 */
function toEventUsage(
  u: CreateMessageResponse['usage'] | undefined,
): TokenUsage | undefined {
  if (u === undefined) return undefined
  return {
    ...u,
    total_input_tokens: u.totalInputTokens,
    totalInputTokens: u.totalInputTokens,
  }
}

/** #166: forward ALL thinking values to the provider seam (camel→snake). */
function toSeamThinking(
  t: ThinkingConfig | undefined,
): { type: string; budget_tokens?: number } | undefined {
  if (!t) return undefined
  return { type: t.type, budget_tokens: t.budgetTokens }
}

export class QueryEngine {
  private config: QueryEngineConfig
  private provider: LLMProvider
  public messages: NormalizedMessageParam[] = []
  private totalUsage: TokenUsage = { input_tokens: 0, output_tokens: 0 }
  private totalCost = 0
  private turnCount = 0
  private compactState: AutoCompactState
  /** #187: suppress repeated no-benefit auto-compaction for the rest of this query. */
  private autoCompactSkipped = false
  private sessionId: string
  private apiTimeMs = 0
  private hookRegistry?: HookRegistry
  private snapshotEngine?: import('./snapshot/index.js').SnapshotEngine
  private _compactBoundaryId?: string
  /** 评审 R1/R12：压缩前消息快照列表（每次实际压缩点压入；query 结束由 Agent 依次消费）。 */
  private readonly preCompactCaptures: NormalizedMessageParam[][] = []
  private logger: Logger
  private store: SessionStore | null
  private coordinator: WriteCoordinator | null
  private diagSink: DiagnosticsSink

  constructor(config: QueryEngineConfig, initialUsage?: { lastInputTokens?: number; lastOutputTokens?: number }) {
    this.config = config
    this.provider = config.runtime.provider
    this.compactState = createAutoCompactState()
    if (initialUsage?.lastInputTokens) {
      this.compactState.lastInputTokens = initialUsage.lastInputTokens
    }
    if (initialUsage?.lastOutputTokens) {
      this.compactState.lastOutputTokens = initialUsage.lastOutputTokens
    }
    this.sessionId = config.sessionId || crypto.randomUUID()
    this.hookRegistry = config.hookRegistry
    this.snapshotEngine = config.snapshotEngine
    this.logger = config.logger ?? createLogger('engine', { level: config.logLevel })
    this.store = config.store ?? null
    this.coordinator = config.coordinator ?? null
    this.diagSink = adaptToDiagnosticsSink(this.logger)
  }

  /**
   * Emit a todo load/save diagnostic (issue #128) — never rethrows, including
   * when the host logger itself throws: a diagnostics failure must never break
   * the conversation.
   */
  private todoErr(err: unknown, action: 'load' | 'save'): void {
    try {
      this.diagSink.warn(`[session] todo ${action} failed`, { sessionId: this.config.sessionId }, err)
    } catch {
      // host logger threw — swallow
    }
  }

  /**
   * Execute hooks for a lifecycle event.
   * Returns hook outputs; never throws.
   */
  private async executeHooks(
    event: import('./hooks.js').HookEvent,
    extra?: Partial<HookInput>,
  ): Promise<HookOutput[]> {
    if (!this.hookRegistry?.hasHooks(event)) return []
    try {
      return await this.hookRegistry.execute(event, {
        event,
        sessionId: this.sessionId,
        cwd: this.config.runtime.cwd,
        ...extra,
      })
    } catch {
      return []
    }
  }

  /**
   * Submit a user message and run the agentic loop.
   * Yields SDKMessage events as the agent works.
   */
  async *submitMessage(
    prompt: AgentInput,
  ): AsyncGenerator<SDKMessage> {
    // Snapshot rich input at the engine boundary (issue #60 review): callers
    // may mutate the blocks array (or nested block objects) while the async
    // loop is in flight — after the user event is yielded but before the
    // provider call. History, provider requests, hooks, and persistence must
    // all observe the content as submitted, so freeze it before anything is
    // yielded. Strings are immutable and skip the copy. structuredClone
    // throws on non-cloneable values (functions, Proxies) — an honest
    // boundary failure instead of silent content divergence downstream.
    const content = typeof prompt === 'string' ? prompt : structuredClone(prompt)
    this.autoCompactSkipped = false

    // Hook: SessionStart
    await this.executeHooks('SessionStart')

    // Hook: UserPromptSubmit — receives an INDEPENDENT clone: the hook API
    // has no input-replacement contract, and in-place mutation of
    // ctx.toolInput must not corrupt the canonical snapshot flowing into
    // history, provider requests, and persistence (issue #60 review round 2).
    // Strings are immutable; clone only when hooks are registered and the
    // input is rich content.
    const userHookResults = await this.executeHooks('UserPromptSubmit', {
      toolInput:
        this.hookRegistry?.hasHooks('UserPromptSubmit') && typeof content !== 'string'
          ? structuredClone(content)
          : content,
    })
    // Check if any hook blocks the submission
    if (userHookResults.some((r) => r.block)) {
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        usage: { ...this.totalUsage },
        num_turns: 0,
        cost: 0,
        errors: ['Blocked by UserPromptSubmit hook'],
      }
      return
    }

    // Add user message
    const userMessageId = crypto.randomUUID()
    const userTimestamp = new Date().toISOString()
    this.messages.push({ role: 'user', content, id: userMessageId, timestamp: userTimestamp })

    // Snapshot workspace before processing — attach to user message for revert support.
    // This must happen before yielding the accepted user event (#195): hosts persist
    // that event immediately, and the durable record must keep the same snapshot
    // metadata as the final checkpoint did before early persistence existed.
    if (this.snapshotEngine) {
      try {
        const beforeHash = await this.snapshotEngine.track()
        const userMsg = this.messages[this.messages.length - 1]
        if (userMsg.role === 'user') {
          userMsg._snapshot = { beforeHash }
        }
      } catch {
        // non-fatal — snapshot tracking is best-effort
      }
    }

    // Emit the user message id so callers (e.g. host applications) can target it for revert.
    yield { type: 'user', uuid: userMessageId, timestamp: userTimestamp } as SDKMessage

    yield* this.runAgentLoop({ expireTodos: true, isContinuation: false })
  }

  /**
   * Continue the current query without appending a synthetic user message,
   * running UserPromptSubmit hooks, taking a new user-input snapshot, or
   * expiring completed todos.
   *
   * Any optional `reminder` is appended ephemerally to the system prompt for
   * this continuation's provider requests and never persisted to history.
   */
  async *continueQuery(
    options?: { reminder?: string },
  ): AsyncGenerator<SDKMessage> {
    this.autoCompactSkipped = false

    // Hook: SessionStart
    await this.executeHooks('SessionStart')

    yield* this.runAgentLoop({
      expireTodos: false,
      continuationReminder: options?.reminder,
      isContinuation: true,
    })
  }

  private async *runAgentLoop(options?: {
    expireTodos?: boolean
    continuationReminder?: string
    isContinuation?: boolean
  }): AsyncGenerator<SDKMessage> {
    // Build static prompt parts once per query; the date block is re-rendered per turn.
    const promptParts = await buildSystemPromptParts(this.config)
    const reminder = options?.continuationReminder?.trim()
    if (reminder) {
      promptParts.afterDate += `\n\n${reminder}`
    }
    let systemPrompt = renderSystemPrompt(promptParts)

    // Seed the FindTool registry's deferredTools (resolved may change between
    // queries via overrides) but PRESERVE activatedTools across queries —
    // activations are session-scoped (per Agent instance's ToolServices),
    // not query-scoped. This avoids re-FindTool-ing the same tools when the
    // user asks follow-up questions in the same session.
    this.config.resolved.services.findTool.deferredTools = this.config.resolved.deferredTools
    // Note: deliberately NOT resetting activatedTools here.

    // Emit init system message
    yield {
      type: 'system',
      subtype: 'init',
      session_id: this.sessionId,
      tools: this.config.resolved.tools.map(t => t.name),
      skills: this.config.resolved.skills.map(s => s.name),
      model: this.config.runtime.model,
      cwd: this.config.runtime.cwd,
      mcp_servers: [],
      permission_mode: 'bypassPermissions',
      system_prompt: systemPrompt,
    } as SDKMessage

    // Agentic loop
    let turnsRemaining = this.config.maxTurns
    let budgetExceeded = false
    let maxOutputRecoveryAttempts = 0
    let streamTruncated = false
    const MAX_OUTPUT_RECOVERY = 3

    // Expire an all-terminal TodoList left over from a PREVIOUS query. This runs
    // once at the start of each new user query, NOT inside the per-turn loop or
    // during internal continuation, so a list the model marks completed survives
    // for in-query visibility and is only cleared when the NEXT user query begins.
    // See issue #32 and #203.
    if (options?.expireTodos !== false && this.store && this.config.sessionId) {
      let todos: TodoInfo[] | null = null
      try {
        todos = await this.store.loadTodos(this.config.sessionId)
      } catch (err) {
        // Read failure: skip expiry — never clear or overwrite on failure.
        this.todoErr(err, 'load')
      }
      if (todos && todos.length > 0 && !hasActiveTodos(todos) && this.coordinator) {
        try {
          await this.coordinator.execute(this.config.sessionId, { kind: 'save-todos', todos: [] })
        } catch (err) {
          this.todoErr(err, 'save')
        }
      }
    }

    let aborted = false
    let pendingEphemeralContinuation: string | null = null
    while (turnsRemaining > 0) {
      if (this.config.abortSignal?.aborted) {
        aborted = true
        break
      }

      systemPrompt = renderSystemPrompt(promptParts)

      // Check budget
      if (this.config.maxBudgetUsd && this.totalCost >= this.config.maxBudgetUsd) {
        budgetExceeded = true
        break
      }

      // Auto-compact if context is too large. Retention window is host-
      // configurable (issue #122); undefined falls through to the 4/2
      // defaults inside compactStream — omitting config changes nothing.
      const effectiveContextWindow = this.config.contextWindow
        ?? getContextWindowSize(this.config.runtime.model)
      if (!this.autoCompactSkipped
        && shouldAutoCompact(this.compactState, this.config.runtime.model, effectiveContextWindow)) {
        for await (const ev of this.compactStream(
          this.config.autoCompactionProtectedQueries,
          this.config.autoCompactionToolProtectedQueries,
          effectiveContextWindow,
        )) {
          if (ev.type === 'compact' && ev.phase === 'end' && ev.skipped) {
            this.autoCompactSkipped = true
          }
          yield ev
        }
      }

      // Session queries halved compaction: summarize the older half when over the limit
      if (this.config.maxSessionQueries && this.config.maxSessionQueries >= 2) {
        if (countSessionQueries(this.messages) > this.config.maxSessionQueries) {
          let sessionSummary = ''
          for await (const ev of this.compactStream(Math.max(1, Math.floor(this.config.maxSessionQueries / 2)))) {
            if (ev.type === 'compact' && ev.phase === 'end') sessionSummary = ev.summary ?? ''
            yield ev
          }
          if (!sessionSummary) {
            // Summary failed: fall back to hard truncation so context always converges
            this.messages = truncateToLastNQueries(this.messages, this.config.maxSessionQueries)
          }
        }
      }

      // Micro-compact first — the original size-decision order. Truncating a
      // bloated tool result may bring the request under the limit without
      // removing any image, and image removal is persisted to the
      // transcript, so it stays the last resort (#54 review).
      let apiMessages = microCompactMessages(
        normalizeMessagesForAPI(this.messages as any[]),
      ) as NormalizedMessageParam[]

      // Enforce request body size limit: strip images from older messages
      // only when truncation alone cannot fit the budget.
      const maxBodyBytes = this.config.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
      const bodySizeResult = enforceBodySizeLimit(apiMessages, maxBodyBytes, systemPrompt)
      apiMessages = bodySizeResult.messages as NormalizedMessageParam[]
      if (bodySizeResult.strippedCount > 0) {
        // Apply the strip plan to the ORIGINAL history objects, matched by
        // block identity, so id/timestamp/_snapshot/rawUsage survive (#54).
        // The normalized provider view never replaces history — not even
        // when normalization merged same-role messages or dropped orphaned
        // tool results (e.g. resumed or externally-appended transcripts).
        const imageStripChanges = applyImageStripPlan(this.messages, bodySizeResult.strippedBlocks)
        // Expose detached replacement records: mutating a host-facing warning
        // must never alter the in-memory transcript or provider request objects.
        const publicStripChanges = imageStripChanges.map((change) => ({
          messageId: change.messageId,
          blockIndex: change.blockIndex,
          ...(change.subIndex !== undefined ? { subIndex: change.subIndex } : {}),
          replacement: { ...change.replacement },
        }))
        yield {
          type: 'system',
          subtype: 'warning',
          message: `Request body exceeded ${maxBodyBytes} byte limit. ${bodySizeResult.strippedCount} image(s) removed from older messages.`,
          imageStripMessageIds: [...new Set(imageStripChanges.map((change) => change.messageId))],
          imageStripChanges: publicStripChanges,
        } as SDKMessage
      }

      // Inject current todos snapshot as a system-reminder at turn boundary.
      // Best-effort: file errors are silently ignored (same policy as the <env> block).
      // Does NOT modify this.messages — the reminder is ephemeral, scoped to this turn's API call.
      // NB: all-terminal leftovers from a PREVIOUS query are expired once at the
      // start of this query (see the cleanup block before the agentic loop), so
      // any non-empty list here is either active work or a list the model itself
      // produced mid-query — both are useful in-query visibility.
      if (this.store && this.config.sessionId) {
        try {
          const todos = await this.store.loadTodos(this.config.sessionId)
          if (todos.length > 0) {
            const reminder = formatTodosReminder(todos)
            apiMessages = [
              ...apiMessages,
              { role: 'user', content: reminder } as NormalizedMessageParam,
            ]
          }
        } catch (err) {
          // load failure: skip injection this turn (never fabricates or clears)
          this.todoErr(err, 'load')
        }
      }

      if (pendingEphemeralContinuation) {
        apiMessages = [
          ...apiMessages,
          { role: 'user', content: pendingEphemeralContinuation } as NormalizedMessageParam,
        ]
        pendingEphemeralContinuation = null
      }

      // Build per-turn tools: eager + activated deferred schemas.
      // Recomputed every turn because activatedTools may grow during the query
      // (e.g. the model called FindTool in turn N — those schemas appear in turn N+1).
      const eagerTools = this.config.resolved.tools.map(toProviderTool)
      const activatedNames = this.config.resolved.services.findTool.activatedTools
      const activatedDeferred = this.config.resolved.deferredTools
        .filter(t => activatedNames.has(t.name))
        .map(toProviderTool)
      const tools = [...eagerTools, ...activatedDeferred]

      this.turnCount++
      turnsRemaining--

      // Make API call with retry via provider
      let response: CreateMessageResponse
      const apiStart = performance.now()

      try {
        if (this.config.includePartialMessages) {
          // Check if provider supports streaming
          if (!this.provider.createMessageStream) {
            throw new Error('Streaming not supported by this provider')
          }

          const chunks: import('./providers/types.js').StreamChunk[] = []
          const streamUsage: any = { input_tokens: 0, output_tokens: 0, totalInputTokens: 0 }
          const seenToolUseIndices = new Set<number>()

          const streamFn = () => this.provider.createMessageStream!({
            model: this.config.runtime.model,
            maxTokens: this.config.runtime.maxTokens,
            system: renderSystemPrompt(promptParts),
            messages: apiMessages,
            tools: tools.length > 0 ? tools : undefined,
            thinking: toSeamThinking(this.config.thinking),
            effort: this.config.effort,
            signal: this.config.abortSignal,
          })

          try {
            for await (const item of withStreamRetry(streamFn, {
              maxRetries: this.config.maxStreamRetries ?? DEFAULT_MAX_STREAM_RETRIES,
              classify: classifyStreamError,
              getDelay: getStreamRetryDelay,
              abortSignal: this.config.abortSignal,
            })) {
              if ((item as any).type === 'retry') {
                const retryEvent = item as RetryEvent
                yield {
                  type: 'system',
                  subtype: 'retry',
                  attempt: retryEvent.attempt,
                  error_type: retryEvent.errorType as SDKRetryMessage['error_type'],
                  delay_ms: retryEvent.delayMs,
                } as SDKRetryMessage
                continue
              }

              if (this.config.abortSignal?.aborted) break

              const chunk = item as import('./providers/types.js').StreamChunk
              chunks.push(chunk)

              if (chunk.warnings && chunk.warnings.length > 0) {
                for (const w of chunk.warnings) {
                  yield { type: 'system', subtype: 'warning', message: w } as any
                }
              }

              if (chunk.type === 'usage' && chunk.usage) {
                streamUsage.input_tokens = chunk.usage.input_tokens
                streamUsage.output_tokens = chunk.usage.output_tokens
                streamUsage.totalInputTokens = chunk.usage.totalInputTokens || chunk.usage.input_tokens
                streamUsage.cache_creation_input_tokens = chunk.usage.cache_creation_input_tokens
                streamUsage.cache_read_input_tokens = chunk.usage.cache_read_input_tokens
                if (chunk.rawUsage) {
                  streamUsage.rawUsage = chunk.rawUsage
                }
              }

              if (chunk.type === 'tool_use') {
                if (!seenToolUseIndices.has(chunk.index)) {
                  seenToolUseIndices.add(chunk.index)
                  yield {
                    type: 'partial_message',
                    partial: {
                      type: 'tool_use',
                      tool_name: chunk.name || '',
                      tool_use_id: chunk.id || '',
                    },
                  }
                }
              }

              if (chunk.type === 'text' || chunk.type === 'thinking') {
                yield {
                  type: 'partial_message',
                  partial: {
                    type: chunk.type,
                    text: chunk.delta || '',
                  },
                }
              }
            }
          } catch (err: any) {
            // Persist partial chunks on any error (mid-stream or abort);
            // rethrow only if we got nothing.
            if (chunks.length === 0) throw err
            streamTruncated = true
          }

          response = buildResponseFromChunks(chunks)
          if (streamUsage.input_tokens > 0 || streamUsage.output_tokens > 0) {
            response.usage = streamUsage
          }
          if (streamUsage.rawUsage) {
            response.rawUsage = streamUsage.rawUsage
          }
        } else {
          // Non-streaming mode
          response = await withRetry(
            async () => {
              return this.provider.createMessage({
                model: this.config.runtime.model,
                maxTokens: Math.min(this.config.runtime.maxTokens, MAX_TOKENS_NON_STREAMING),
                system: renderSystemPrompt(promptParts),
                messages: apiMessages,
                tools: tools.length > 0 ? tools : undefined,
                thinking: toSeamThinking(this.config.thinking),
                effort: this.config.effort,
              })
            },
            undefined,
            this.config.abortSignal,
          )

          if (response.warnings && response.warnings.length > 0) {
            for (const w of response.warnings) {
              yield { type: 'system', subtype: 'warning', message: w } as any
            }
          }
        }
      } catch (err: any) {
        // Handle prompt-too-long by compacting
        if (isPromptTooLongError(err) && !this.compactState.compacted) {
          try {
            const result = await compactConversation(
              this.provider,
              this.config.runtime.model,
              this.messages as any[],
              this.compactState,
            )
            // R12/R20/R21 + #188：只有非空摘要才是成功压缩。失败/空摘要不能
            // 捕获伪 pre-state，也不能覆盖当前历史后重试。
            if (result.summary.length > 0) {
              const compacted = result.compactedMessages as NormalizedMessageParam[]
              this.preCompactCaptures.push(this.messages)
              this.messages = compacted
              this.compactState = result.state
              // All messages were summarized — nothing to revert to
              this._compactBoundaryId = undefined
              turnsRemaining++ // Retry this turn
              this.turnCount--
              continue
            }
          } catch {
            // Can't compact, give up
          }
        }

        yield {
          type: 'result',
          subtype: 'error',
          error_type: classifyStreamError(err).type,
          usage: { ...this.totalUsage },
          num_turns: this.turnCount,
          cost: this.totalCost,
          errors: [err.message],
        }
        return
      }

      // Track API timing
      this.apiTimeMs += performance.now() - apiStart

      // Track usage (normalized by provider)
      if (response.usage) {
        this.totalUsage.input_tokens = response.usage.input_tokens
        this.totalUsage.output_tokens = response.usage.output_tokens
        this.totalUsage.cache_creation_input_tokens = response.usage.cache_creation_input_tokens
        this.totalUsage.cache_read_input_tokens = response.usage.cache_read_input_tokens
        this.totalUsage.total_input_tokens = response.usage.totalInputTokens
        this.totalCost += estimateCost(this.config.runtime.model, response.usage)
        this.compactState.lastInputTokens = response.usage.totalInputTokens || response.usage.input_tokens
        this.compactState.lastOutputTokens = response.usage.output_tokens
      }

      pruneMessages(this.messages)

      // Add assistant message to conversation (same UUID that will be yielded)
      const assistantUuid = crypto.randomUUID()
      const assistantTimestamp = new Date().toISOString()
      const messageThoughtSignature = response.thought_signature !== undefined
        ? { thought_signature: response.thought_signature }
        : {}
      this.messages.push({
        role: 'assistant',
        content: response.content as any,
        rawUsage: response.rawUsage,
        id: assistantUuid,
        timestamp: assistantTimestamp,
        ...messageThoughtSignature,
      })

      // Yield assistant message
      yield {
        type: 'assistant',
        uuid: assistantUuid,
        timestamp: assistantTimestamp,
        message: {
          role: 'assistant',
          content: response.content as any,
          ...messageThoughtSignature,
        },
        usage: toEventUsage(response.usage),
      }

      // Handle max_output_tokens recovery
      if (response.stopReason === 'max_tokens' && maxOutputRecoveryAttempts < MAX_OUTPUT_RECOVERY) {
        const hasToolUse = response.content.some((b: any) => b.type === 'tool_use')

        if (hasToolUse) {
          yield {
            type: 'system',
            subtype: 'warning',
            message: `Output truncated (max_tokens). Tool call(s) may have incomplete arguments.`,
          } as any
        } else {
          yield {
            type: 'system',
            subtype: 'warning',
            message: `Output truncated (max_tokens). Text response was cut off.`,
          } as any
          maxOutputRecoveryAttempts++
          if (options?.isContinuation) {
            // Keep max_tokens text recovery ephemeral during continueQuery so
            // durable history and messageLog never gain a fake user query (#203).
            pendingEphemeralContinuation = 'Please continue from where you left off.'
          } else {
            this.messages.push({
              role: 'user',
              id: crypto.randomUUID(),
              timestamp: new Date().toISOString(),
              content: 'Please continue from where you left off.',
            })
          }
          continue
        }
      }

      // Check for tool use
      const toolUseBlocks = response.content.filter(
        (block): block is ToolUseBlock => block.type === 'tool_use',
      )

      if (toolUseBlocks.length === 0) {
        break // No tool calls - agent is done
      }

      // Reset max_output recovery counter on successful tool use
      maxOutputRecoveryAttempts = 0

      // #144: entry points (stream accumulator / non-streaming provider parse)
      // already normalized argument strings — bounded to ONE extra parse for
      // double-encoded objects — and recorded unrecoverable ones on
      // response.toolInputErrors. This sanitize is now purely defensive: any
      // string that still reaches here is replaced with {} solely so the API
      // accepts the transcript on subsequent turns.
      //
      // Contract: at this point in the flow, the last message in this.messages is
      // the assistant message we just decoded from the stream (no user/tool_result
      // message has been pushed yet — that happens inside executeTools below).
      // The `role === 'assistant'` guard is the runtime assertion of this contract.
      const toolInputErrors = new Map<string, ToolInputFormatError>()
      for (const e of response.toolInputErrors ?? []) toolInputErrors.set(e.id, e)
      const assistantMsgPreExec = this.messages[this.messages.length - 1]
      if (assistantMsgPreExec?.role === 'assistant' && Array.isArray(assistantMsgPreExec.content)) {
        for (const block of assistantMsgPreExec.content as any[]) {
          if (block.type === 'tool_use' && typeof block.input === 'string') {
            block.input = {}
          }
        }
      }

      // Yield warning if any tool call had truncated input
      const truncatedCount = toolUseBlocks.filter((b) => typeof b.input === 'string').length
      if (truncatedCount > 0) {
        yield {
          type: 'system',
          subtype: 'warning',
          message: `Output truncated. ${truncatedCount} tool call(s) had incomplete/unparseable JSON arguments.`,
        } as any
      }

      // Stream events from executeTools (subagent + tool_result real-time,
      // tools_complete at end of batch). Aborts break out of the loop.
      const toolCtx: import('./engine/tool-executor.js').ToolExecutionContext = {
        config: this.config,
        messages: this.messages,
        sessionId: this.sessionId,
        hooks: this.hookRegistry,
        logger: this.logger.child({ component: 'tool-executor' }),
        toolInputErrors, // #144: format errors recorded during the pre-execution normalize
      }
      for await (const event of executeToolsFn(toolCtx, toolUseBlocks)) {
        if (this.config.abortSignal?.aborted) break
        yield event as any
      }

      if (response.stopReason === 'end_turn') break
    }

    // Hook: Stop (end of agentic loop)
    await this.executeHooks('Stop')

    // Hook: SessionEnd
    await this.executeHooks('SessionEnd')

    // Yield enriched final result
    const endSubtype = aborted
      ? 'error_during_execution'
      : budgetExceeded
        ? 'error_max_budget_usd'
        : turnsRemaining <= 0
          ? 'error_max_turns'
          : 'success'

    yield {
      type: 'result',
      subtype: endSubtype,
      session_id: this.sessionId,
      is_error: endSubtype !== 'success',
      ...(aborted ? { errors: ['Query aborted'] } : {}),
      num_turns: this.turnCount,
      total_cost_usd: this.totalCost,
      duration_api_ms: Math.round(this.apiTimeMs),
      usage: { ...this.totalUsage },
      model_usage: { [this.config.runtime.model]: { input_tokens: this.totalUsage.input_tokens, output_tokens: this.totalUsage.output_tokens } },
      cost: this.totalCost,
      truncated: streamTruncated || undefined,
    }
  }

  /**
   * Get current messages for session persistence.
   */
  getMessages(): NormalizedMessageParam[] {
    return [...this.messages]
  }

  /**
   * Take a deep-copy snapshot of the current engine state.
   * Used by RevertService for conversation rollback.
   */
  snapshot(): EngineSnapshot {
    return {
      messages: this.messages.map((msg) => ({
        ...msg,
        content: typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((b: any) => ({ ...b }))
            : msg.content,
      })),
      totalUsage: { ...this.totalUsage },
      totalCost: this.totalCost,
      turnCount: this.turnCount,
    }
  }

  /**
   * Restore engine state from a snapshot.
   * Modifies messages in-place so existing array references stay valid.
   */
  restore(snap: EngineSnapshot): void {
    this.messages.length = 0
    this.messages.push(...snap.messages.map((msg) => ({
      ...msg,
      content: typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((b: any) => ({ ...b }))
          : msg.content,
    })))
    this.totalUsage = { ...snap.totalUsage }
    this.totalCost = snap.totalCost
    this.turnCount = snap.turnCount
  }

  /**
   * ID of the oldest message that survived auto-compaction.
   * Messages before this boundary were summarized and can no longer be reverted to.
   */
  get compactBoundaryId(): string | undefined {
    return this._compactBoundaryId
  }

  getUsage(): TokenUsage {
    return { ...this.totalUsage }
  }

  /**
   * Get total cost.
   */
  getCost(): number {
    return this.totalCost
  }

  /**
   * Get current compact state for persistence.
   */
  getState(): { lastInputTokens: number; lastOutputTokens: number } {
    return {
      lastInputTokens: this.compactState.lastInputTokens,
      lastOutputTokens: this.compactState.lastOutputTokens,
    }
  }

  /**
   * Manually trigger compaction of the current conversation.
   *
   * Summarizes older history while protecting the most recent queries, firing
   * PreCompact/PostCompact hooks. Streams `compact` events (start/progress/end)
   * so callers can surface progress (e.g. a `/compact` command). This is the
   * same algorithm used by auto-compaction, so behavior is identical.
   */
  async *compactStream(
    protectedQueries?: number,
    toolProtectedQueries?: number,
    contextWindow?: number,
  ): AsyncGenerator<SDKCompactMessage> {
    await this.executeHooks('PreCompact')
    try {
      const gen = compactMessagesStream({
        provider: this.provider,
        model: this.config.runtime.model,
        messages: this.messages,
        state: this.compactState,
        protectedQueries,
        toolProtectedQueries,
        contextWindow,
      })
      while (true) {
        const next = await gen.next()
        if (next.done) {
          // 评审 R1/R12/R20 + #188：以压缩器的明确成功结果为判据。消息数不变
          // 的摘要替换同样是真实压缩，必须逐次捕获，不能漏掉中间审计事件。
          if (next.value.compacted) {
            this.preCompactCaptures.push(this.messages)
          }
          this.messages = next.value.messages
          this.compactState = next.value.state
          // Record compact boundary: first surviving message after summary
          // Compacted messages = [summary-user, summary-assistant, ...tail, lastMsg]
          // tail starts at index 2
          if (this.messages.length > 2) {
            const tailStart = this.messages[2]
            this._compactBoundaryId = tailStart?.id
          }
          break
        }
        yield next.value
      }
      await this.executeHooks('PostCompact')
    } catch {
      // Leave messages unchanged on failure; skip PostCompact
    }
  }

  /** 消费全部压缩前快照（一次性——取后即清；无压缩返回空数组）。 */
  consumePreCompactCaptures(): NormalizedMessageParam[][] {
    return this.preCompactCaptures.splice(0, this.preCompactCaptures.length)
  }

  /**
   * Manually trigger compaction (non-streaming convenience wrapper).
   *
   * Consumes `compactStream()` and returns the resulting summary. Useful when a
   * caller does not need incremental progress events.
   */
  async compact(protectedQueries?: number, toolProtectedQueries?: number): Promise<{ summary: string; compacted: boolean }> {
    let summary = ''
    for await (const ev of this.compactStream(protectedQueries, toolProtectedQueries)) {
      if (ev.type === 'compact' && ev.phase === 'end') {
        summary = ev.summary ?? ''
      }
    }
    return { summary, compacted: summary.length > 0 }
  }
}
