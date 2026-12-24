/**
 * Core type definitions for the Agent SDK
 */

import type { NormalizedMessageParam } from './providers/types.js'
import type { ToolServices } from './tools/services.js'

// Content block types (provider-agnostic, compatible with Anthropic format)
export type ContentBlockParam =
  | { type: 'text'; text: string }
  | { type: 'image'; source: any }
  | { type: 'tool_use'; id: string; name: string; input: any; thought_signature?: string }
  | { type: 'tool_result'; tool_use_id: string; content: string | any[]; is_error?: boolean }

/**
 * Input accepted by the public query/prompt APIs: a plain string or rich
 * content blocks (e.g. text + image). Strings remain fully supported.
 */
export type AgentInput = string | ContentBlockParam[]

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: any; thought_signature?: string }
  | { type: 'thinking'; thinking: string }

// --------------------------------------------------------------------------
// Message Types
// --------------------------------------------------------------------------

export type MessageRole = 'user' | 'assistant'

export interface ConversationMessage {
  role: MessageRole
  content: string | ContentBlockParam[]
}

export interface UserMessage {
  type: 'user'
  message: ConversationMessage
  uuid: string
  timestamp: string
}

export interface AssistantMessage {
  type: 'assistant'
  message: {
    role: 'assistant'
    content: ContentBlock[]
    /** Opaque Gemini thought signature carried by this assistant message. */
    thought_signature?: string
  }
  uuid: string
  timestamp: string
  usage?: TokenUsage
  cost?: number
}

export type Message = UserMessage | AssistantMessage

// --------------------------------------------------------------------------
// SDK Message Types (streaming events)
// --------------------------------------------------------------------------

export type SDKMessage =
  | SDKUserMessage
  | SDKAssistantMessage
  | SDKToolResultMessage
  | SDKToolsCompleteMessage
  | SDKResultMessage
  | SDKPartialMessage
  | SDKSystemMessage
  | SDKCompactBoundaryMessage
  | SDKCompactMessage
  | SDKStatusMessage
  | SDKTaskNotificationMessage
  | SDKRateLimitEvent
  | SDKRetryMessage
  | SDKSubagentMessage
  | SDKSkillsUpdatedMessage
  | SDKWarningMessage

export interface SDKUserMessage {
  type: 'user'
  /** UUID of the user message just added to the conversation. */
  uuid: string
  /** When the message entered engine history — identical to the history message's timestamp. */
  timestamp: string
  /** True when the accepted input was durably checkpointed before model work started. */
  persisted?: boolean
  /** Checkpoint operation receipt for the durable accepted input, when persistence is enabled. */
  operationId?: string
  /** Session revision written by that checkpoint. */
  revision?: number
}

export interface SDKAssistantMessage {
  type: 'assistant'
  /** UUID of the assistant message just generated. */
  uuid: string
  session_id?: string
  /** When the message entered engine history — identical to the history message's timestamp. */
  timestamp: string
  message: {
    role: 'assistant'
    content: ContentBlock[]
    /** Opaque Gemini thought signature carried by this assistant message. */
    thought_signature?: string
  }
  parent_tool_use_id?: string | null
  usage?: TokenUsage
}

export interface SDKToolResultMessage {
  type: 'tool_result'
  result: {
    tool_use_id: string
    tool_name: string
    output: string
    /** True when the tool call failed (error, denied, aborted, etc.). */
    is_error?: boolean
    /** Structured data for UI rendering. Not sent to LLM, not persisted to transcript. */
    metadata?: unknown
  }
}

export interface SDKToolsCompleteMessage {
  type: 'tools_complete'
  /** All tool_use IDs in this batch, in block order */
  tool_use_ids: string[]
  /** Number of tool_result events emitted for this batch (should equal tool_use_ids.length) */
  tool_results_count: number
  /** Result metadata for reconciliation (no output content — that's in tool_result events) */
  results: Array<{
    tool_use_id: string
    tool_name: string
    is_error: boolean
  }>
}

export interface SDKResultMessage {
  type: 'result'
  subtype: 'success' | 'error_max_turns' | 'error_during_execution' | 'error_max_budget_usd' | string
  uuid?: string
  session_id?: string
  is_error?: boolean
  num_turns?: number
  result?: string
  stop_reason?: string | null
  total_cost_usd?: number
  duration_ms?: number
  duration_api_ms?: number
  usage?: TokenUsage
  model_usage?: Record<string, { input_tokens: number; output_tokens: number }>
  permission_denials?: Array<{ tool: string; reason: string }>
  structured_output?: unknown
  errors?: string[]
  /** Structured classification when subtype is an error (from classifyError). */
  error_type?: 'connection' | 'rate_limit' | 'overloaded' | 'server' | 'auth' | 'prompt_too_long' | 'unknown'
  /** True when the LLM stream broke mid-response and partial content was used. */
  truncated?: boolean
  /** @deprecated Use total_cost_usd */
  cost?: number
}

export interface SDKPartialMessage {
  type: 'partial_message'
  partial: {
    type: 'text' | 'thinking' | 'tool_use'
    text?: string
    tool_name?: string
    tool_use_id?: string
  }
}

/** Emitted once at session start with initialization info. */
export interface SDKSystemMessage {
  type: 'system'
  subtype: 'init'
  uuid?: string
  session_id: string
  tools: string[]
  skills?: string[]
  model: string
  cwd: string
  mcp_servers: Array<{ name: string; status: string }>
  permission_mode: string
  system_prompt?: string
}

/** Emitted when the available skills list changes. */
export interface SDKSkillsUpdatedMessage {
  type: 'system'
  subtype: 'skills_updated'
  skills: string[]
  added?: string[]
  removed?: string[]
}

/** Marks a compaction boundary in the conversation. */
export interface SDKCompactBoundaryMessage {
  type: 'system'
  subtype: 'compact_boundary'
  summary?: string
}

/** One image-to-text replacement performed by request-size stripping. */
export interface SDKImageStripChange {
  messageId: string
  /** Index in the containing message's content array. */
  blockIndex: number
  /** Present for an image nested inside a tool_result block's content array. */
  subIndex?: number
  replacement: { type: 'text'; text: string }
}

/** Non-fatal warning during agent execution (e.g. images stripped because model doesn't support them). */
export interface SDKWarningMessage {
  type: 'system'
  subtype: 'warning'
  message: string
  /**
   * Present on request-size image-strip warnings: transcript message IDs whose
   * image blocks were replaced with text placeholders in memory (#195 review).
   * The replacement is persisted before the next provider request starts.
   */
  imageStripMessageIds?: string[]
  /** Exact block replacements applied by image stripping (preserves other text). */
  imageStripChanges?: SDKImageStripChange[]
}

/** Streaming events emitted during auto-compaction. */
export interface SDKCompactMessage {
  type: 'compact'
  phase: 'start' | 'progress' | 'end'
  text?: string
  summary?: string
  /**
   * Sanitized provider error when compaction failed (#109). Present ONLY on
   * the terminal `end` event of a failed compaction; undefined on success,
   * nothing-to-compact, and cancellation.
   */
  error?: string
  /** True when auto-compaction was skipped because it could not materially reduce context. */
  skipped?: boolean
  /** Sanitized, host-displayable reason for a skipped compaction. */
  reason?: string
}

/** Status update during long operations. */
export interface SDKStatusMessage {
  type: 'system'
  subtype: 'status'
  message: string
}

/** Task lifecycle notification. */
export interface SDKTaskNotificationMessage {
  type: 'system'
  subtype: 'task_notification'
  task_id: string
  status: string
  message?: string
}

/** Rate limit event. */
export interface SDKRateLimitEvent {
  type: 'system'
  subtype: 'rate_limit'
  retry_after_ms?: number
  message: string
}

/**
 * Emitted when the LLM stream is being retried after a transient failure.
 * Carries structured data only — rendering/i18n is the consumer's job.
 */
export interface SDKRetryMessage {
  type: 'system'
  subtype: 'retry'
  /** 1-based retry attempt number. */
  attempt: number
  /** Classification of the error that triggered the retry. */
  error_type: 'connection' | 'rate_limit' | 'overloaded' | 'server' | 'auth' | 'prompt_too_long' | 'unknown'
  /** How long the SDK waits before this retry, in milliseconds. */
  delay_ms: number
}

/** Emitted by MultiTask / Task the instant a subtask's IIFE resolves,
 *  carrying parent-level semantic state (post all post-processing).
 *  Wraps inside an SDKSubagentMessage; outer wrapper provides the
 *  parent_tool_use_id, session_id, task_index, task_description context. */
export interface SDKSubtaskCompletedEvent {
  type: 'subtask_completed'
  /** Parent-level final status — NOT the inner engine's raw subtype. */
  status: 'completed' | 'failed' | 'aborted'
  /** Subtask final output text (warning placeholder when maxTurnsHit with no text). */
  output: string | null
  /** Reason on failure/abort; null on success. */
  error: string | null
  /** Distinct tool names invoked by the subtask. */
  toolsUsed: string[]
  /** Whether the subtask hit the maxTurns limit (status may still be 'completed'). */
  maxTurnsHit: boolean
}

/** Subagent streaming event — wraps a subagent's SDKMessage for the parent stream. */
export interface SDKSubagentMessage {
  type: 'subagent'
  /** The tool_use_id of the parent Task tool call that spawned this subagent */
  parent_tool_use_id: string
  /** The subagent's session ID */
  session_id?: string
  /** Index of the subtask within a MultiTask call */
  task_index?: number
  /** Description of the subtask within a MultiTask call */
  task_description?: string
  /** The subagent event (assistant, partial_message, tool_result, etc.) */
  event:
    | SDKAssistantMessage
    | SDKToolResultMessage
    | SDKPartialMessage
    | SDKSystemMessage
    | SDKSubtaskCompletedEvent
}

// --------------------------------------------------------------------------
// Token Usage
// --------------------------------------------------------------------------

/**
 * 归一化 token 用量（#149 权威契约）。注意：中间事件的运行时对象还可能携带
 * 未在声明内的 `rawUsage` 键（provider 原始负载）——归一函数必须以扩展 spread
 * 保留它；消费方不应依赖其存在。
 */
export interface TokenUsage {
  /** 该次 LLM 请求的输入 token。跨 provider 语义差异：OpenAI 形态含 cached
   *  input；Anthropic 形态不含（cache 走 cache_* 独立字段）。需要「含 cache
   *  的输入总量」一律读 total_input_tokens，勿自行相加。 */
  input_tokens: number
  /** 该次 LLM 请求的输出 token。 */
  output_tokens: number
  /** cache 写入 token；缺失 = 该 provider 不上报该维度，0 = 真零写入。 */
  cache_creation_input_tokens?: number
  /** cache 读取命中 token；缺失/0 语义同上。 */
  cache_read_input_tokens?: number
  /** 权威输入总量：含 cache 且恰好计入一次（Anthropic = input + cache_read +
   *  cache_creation；OpenAI = prompt_tokens 本身含 cached）。per-request：描述
   *  单次 LLM 请求；最终 result 面若某请求未上报 usage，沿用上一次记录值
   *  （engine 守卫内赋值，非累计）。经 engine 归一的 assistant 事件恒有值
   *  （可为 0）；可选性为历史数据、未上报形态与早期错误路径初始两字段的兼容
   *  留口。 */
  total_input_tokens?: number
  /** @deprecated 用 total_input_tokens；恒与其同值。**仅中间事件面（流式与非
   *  流式）的运行时对象携带**（过渡别名，既有运行时输出的显式化）；最终 result
   *  面从不输出此字段。移除窗口：保留至整个 v4.x，移除仅可能发生在 v5.0.0
   *  major 且须在其 changelog 显著标注。 */
  totalInputTokens?: number
}

// --------------------------------------------------------------------------
// Tool Types
// --------------------------------------------------------------------------

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: ToolInputSchema
  call: (input: any, context: ToolContext) => Promise<ToolResult>
  isReadOnly?: () => boolean
  isConcurrencySafe?: () => boolean
  isEnabled?: () => boolean
  prompt?: (context: ToolContext) => Promise<string>

  /**
   * One-line summary (≤120 chars recommended), used in the deferred-tools
   * catalog injected into the system prompt. Should be a plain description
   * of what the tool does — no usage instructions, no parameter docs.
   *
   * If absent, the catalog falls back to `truncateForCatalog(description)`
   * (200 chars + '...(more)' suffix on overflow). See src/tools/helpers.ts.
   *
   * Only required for tools marked `deferred: true`. Eager tools don't
   * appear in the catalog, so this field is unused for them.
   */
  shortDescription?: string

  /**
   * If true, this tool is NOT eagerly loaded into the provider's `tools`
   * array. The model must use FindTool to load its full schema before
   * invoking it. Default: false (eager).
   *
   * NOTE: "deferred" is about schema visibility, NOT access control.
   */
  deferred?: boolean
}

export interface ToolInputSchema {
  type: 'object'
  properties: Record<string, any>
  required?: string[]
}

/** TodoWrite tool types (issue #128): moved here so SessionStorage can reference them. */
export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const
export const TODO_PRIORITIES = ['high', 'medium', 'low'] as const
export type TodoStatus = typeof TODO_STATUSES[number]
export type TodoPriority = typeof TODO_PRIORITIES[number]
export interface TodoInfo {
  content: string
  status: TodoStatus
  priority: TodoPriority
}

export interface ToolContext {
  cwd: string
  abortSignal?: AbortSignal
  /** The tool_use_id of the current tool call that spawned this execution */
  toolUseId?: string
  sessionId?: string
  /** Agent identifier for memory isolation */
  agentId: string
  /** Per-agent tool services for state isolation */
  services: ToolServices
  /** Resolved environment for tool subprocesses. Pre-computed by the engine
   *  from AgentOptions.toolEnv + toolEnvInherit. Tools should pass this
   *  directly to spawn() / crossSpawn() as the env option. */
  subprocessEnv: Record<string, string | undefined>
  /** Diagnostics sink surfaced to tools (#78) — subagent launchers forward
   *  it so child engines inherit the parent's diagnostics channel. */
  diagnostics?: import('./utils/diagnostics.js').DiagnosticsSink
  /** v4 SessionStore (issue #131 P3) — TodoWrite persists through the coordinator. */
  store?: import('./store/session-store.js').SessionStore
  /** v4 WriteCoordinator (issue #131 P3) — required for v4 write paths */
  coordinator?: import('./store/coordinator.js').WriteCoordinator
  /** v4 ownership of the OWNING agent (issue #131 P3 R2) — Task/MultiTask derive child ownership from it. */
  ownership?: import('./store/types.js').SessionOwnership
}

/** Context available to the Skill tool: resolved skill set + registry. */
export interface SkillContext extends ToolContext {
  resolvedSkills: import('./skills/types.js').SkillDefinition[]
  skillRegistry: import('./skills/registry.js').SkillRegistry
}

/** Context available to subagent-spawning tools (Task/MultiTask). */
export interface SubagentContext extends ToolContext {
  /** Runtime-global environment inherited from the parent session (issue #72). */
  runtime: RuntimeEnvironment
  subAgents: Record<string, AgentDefinition>
  /**
   * Emit an event to the parent agent's streaming output.
   * Used by tools like TaskTool to propagate subagent events.
   */
  emitEvent?: (event: SDKMessage) => void
}

export interface ToolResult {
  type: 'tool_result'
  tool_use_id: string
  content: string | any[]
  is_error?: boolean
  /** Structured data for UI rendering. Not sent to LLM, not persisted to transcript. */
  metadata?: unknown
}

// --------------------------------------------------------------------------
// Permission Types
// --------------------------------------------------------------------------

export type PermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'plan'
  | 'dontAsk'
  | 'auto'

export type PermissionBehavior = 'allow' | 'deny'

export type CanUseToolResult = {
  behavior: PermissionBehavior
  updatedInput?: unknown
  message?: string
}

export type CanUseToolFn = (
  tool: ToolDefinition,
  input: unknown,
) => Promise<CanUseToolResult>

// --------------------------------------------------------------------------
// MCP Types
// --------------------------------------------------------------------------

export type McpServerConfig =
  | McpStdioConfig
  | McpSseConfig
  | McpHttpConfig

/**
 * Accepted `type` / `transport` spellings for the MCP Streamable HTTP transport.
 *
 * The SDK treats all of these as equivalent and instantiates
 * `StreamableHTTPClientTransport` for each:
 *   - `streamable_http` — canonical spelling (matches the MCP spec)
 *   - `streamable-http` — kebab-case alias common in ecosystem config files
 *   - `http`            — backwards-compatible alias (pre-existing SDK spelling)
 *
 * When the selector is omitted entirely (neither `type` nor `transport`), the
 * SDK infers the transport from the other fields: `command` present → stdio,
 * `url` present → Streamable HTTP. See `McpHttpConfig` and `McpStdioConfig`.
 *
 * The selector may be supplied via either `type` or `transport`. The two field
 * names exist because portable MCP config files (e.g. `.agents/mcp.json`) and
 * provider documentation use both spellings; the SDK accepts either. If both
 * are present and normalize to different transport kinds, the SDK fails fast
 * with a conflict error rather than silently choosing one.
 */
export type McpStreamableHttpType = 'http' | 'streamable_http' | 'streamable-http'

export interface McpRetryPolicy {
  /** Maximum number of initialization retries. */
  maxRetries?: number
  /** Initialization timeout in milliseconds. */
  timeoutMs?: number
}

export interface McpStdioConfig {
  type?: 'stdio'
  /** Alternate selector field name for `type`. See `McpStreamableHttpType` doc. */
  transport?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  /**
   * Working directory for the spawned MCP server process.
   *
   * - Explicit value wins.
   * - When omitted, the Agent SDK falls back to `AgentOptions.cwd` before
   *   passing the config to the underlying transport. If neither is set, the
   *   MCP SDK default (`process.cwd()`) applies.
   *
   * Relative `command` paths and relative entries in `args` resolve against
   * this directory.
   */
  cwd?: string
  /**
   * stderr policy for the spawned MCP server process.
   *
   * - omitted: upstream MCP SDK default `"inherit"` — child stderr goes to
   *   the host process's stderr (pre-3.0.3 behavior, unchanged).
   * - `"ignore"`: child stderr is discarded. Hosts with strict output
   *   boundaries (e.g. agent-runtime) should set this.
   *
   * `"pipe"` is intentionally not exposed: the SDK offers no stderr
   * consumer, so piping without draining risks buffer backpressure.
   * A controlled consumption / logger-callback contract is tracked in #78.
   */
  stderr?: 'inherit' | 'ignore'
  retryPolicy?: McpRetryPolicy
  /**
   * Override the global MCP deferred default for this server's tools.
   * - undefined: use global default (deferred when eagerMcp is false/absent; eager when eagerMcp is true)
   * - true: force this server's tools to be deferred
   * - false: force this server's tools to be eager
   *
   * See AgentOptions.eagerMcp for the global default.
   */
  deferred?: boolean
}

/**
 * #163: per-request MCP header resolution. The same shared connection can
 * send different identity headers per in-flight session (e.g. `X-User-Id`
 * sourced from the current session by the host runtime). Resolution
 * failures surface as sanitized errors — the message never contains header
 * keys or values (they may carry identity credentials). Merge order: on
 * same-name conflicts the provider wins; untouched transport headers
 * (mcp-session-id, Content-Type, ...) pass through.
 */
export type McpHeaderProvider = () => Record<string, string> | Promise<Record<string, string>>

export interface McpSseConfig {
  type?: 'sse'
  /** Alternate selector field name for `type`. See `McpStreamableHttpType` doc. */
  transport?: 'sse'
  url: string
  /**
   * Static headers (written into the transport once at connect — unchanged
   * behavior), or a provider resolved PER REQUEST on the same shared
   * connection (#163). Ignored for stdio transports.
   */
  headers?: Record<string, string> | McpHeaderProvider
  retryPolicy?: McpRetryPolicy
  /**
   * Override the global MCP deferred default for this server's tools.
   * - undefined: use global default (deferred when eagerMcp is false/absent; eager when eagerMcp is true)
   * - true: force this server's tools to be deferred
   * - false: force this server's tools to be eager
   *
   * See AgentOptions.eagerMcp for the global default.
   */
  deferred?: boolean
}

export interface McpHttpConfig {
  /**
   * Transport selector. Accepts the standard Streamable HTTP spellings
   * (`streamable_http`, `streamable-http`) plus the backwards-compatible
   * `http` alias. See `McpStreamableHttpType`.
   *
   * When omitted, the SDK infers Streamable HTTP from the presence of `url`
   * (and absence of `command`).
   */
  type?: McpStreamableHttpType
  /** Alternate selector field name for `type`. See `McpStreamableHttpType` doc. */
  transport?: McpStreamableHttpType
  url: string
  /**
   * Static headers (written into the transport once at connect — unchanged
   * behavior), or a provider resolved PER REQUEST on the same shared
   * connection (#163). Ignored for stdio transports.
   */
  headers?: Record<string, string> | McpHeaderProvider
  retryPolicy?: McpRetryPolicy
  /**
   * Override the global MCP deferred default for this server's tools.
   * - undefined: use global default (deferred when eagerMcp is false/absent; eager when eagerMcp is true)
   * - true: force this server's tools to be deferred
   * - false: force this server's tools to be eager
   *
   * See AgentOptions.eagerMcp for the global default.
   */
  deferred?: boolean
}

// --------------------------------------------------------------------------
// Agent Types
// --------------------------------------------------------------------------

export type PromptSpec = string | { type: 'preset'; preset: SystemPromptPreset; append?: string }

export interface AgentDefinition {
  description: string
  prompt: PromptSpec
  /** Appended to the resolved system prompt */
  appendPrompt?: string
  maxTurns?: number
  /** Agent-local capabilities (issue #72). Unset = empty pool (spawn) / assembled view (root). */
  capabilities?: AgentCapabilities
  /** Root-only: filters the runtime skill registry. Ignored at spawn — subagents use capabilities.skills. */
  availableSkills?: string[]
}

/** Runtime-global environment — one per Runtime/session, inherited by every agent (issue #72). */
export interface RuntimeEnvironment {
  provider: import('./providers/types.js').LLMProvider
  model: string
  maxTokens: number
  cwd: string
  subprocessEnv: Record<string, string | undefined>
  settingSources?: SettingSource[]
  /**
   * Runtime-level host services (askUser/config/webSearch/webFetch/cron are
   * shared by reference). `findTool` is the ONE per-agent exception: callers
   * own its lifetime — root reuses the Agent's session registry across
   * queries; every spawn passes a fresh one.
   */
  toolServices: import('./tools/services.js').ToolServices
}

/** Agent-local capabilities — isolated per agent; NEVER inherited from parent (issue #72). */
export interface AgentCapabilities {
  /** Materialized MCP/connection tools. Default []. No parent fallback. */
  connectionTools?: ToolDefinition[]
  /** Default []. No parent fallback. */
  customTools?: ToolDefinition[]
  /** Agent-owned skill set. Default: root = assembled registry view; spawn = []. */
  skills?: import('./skills/types.js').SkillDefinition[]
  /** Allow-list gating built-in tools ONLY (issue #64 contract). */
  allowedTools?: string[]
  /** Deny-list applied to the full merged pool. */
  disallowedTools?: string[]
}

/** An agent's effective capabilities, resolved exactly once by resolveAgent. */
export interface ResolvedAgent {
  definition: AgentDefinition
  tools: ToolDefinition[]
  deferredTools: ToolDefinition[]
  skills: import('./skills/types.js').SkillDefinition[]
  /** Per-agent tool services; the findTool registry is owned by this agent (issue #72). */
  services: import('./tools/services.js').ToolServices
  /** Per-agent skill registry view (consumed by the Skill tool and prompts). */
  skillRegistry: import('./skills/registry.js').SkillRegistry
}

export interface ThinkingConfig {
  type: 'adaptive' | 'enabled' | 'disabled'
  budgetTokens?: number
}

// --------------------------------------------------------------------------
// Sandbox Types
// --------------------------------------------------------------------------

export interface SandboxSettings {
  enabled?: boolean
  autoAllowBashIfSandboxed?: boolean
  excludedCommands?: string[]
  allowUnsandboxedCommands?: boolean
  network?: SandboxNetworkConfig
  filesystem?: SandboxFilesystemConfig
  ignoreViolations?: Record<string, string[]>
  enableWeakerNestedSandbox?: boolean
  ripgrep?: { command: string; args?: string[] }
}

export interface SandboxNetworkConfig {
  allowedDomains?: string[]
  allowManagedDomainsOnly?: boolean
  allowLocalBinding?: boolean
  allowUnixSockets?: string[]
  allowAllUnixSockets?: boolean
  httpProxyPort?: number
  socksProxyPort?: number
}

export interface SandboxFilesystemConfig {
  allowWrite?: string[]
  denyWrite?: string[]
  denyRead?: string[]
}

// --------------------------------------------------------------------------
// Output Format
// --------------------------------------------------------------------------

export interface OutputFormat {
  type: 'json_schema'
  schema: Record<string, unknown>
}

// --------------------------------------------------------------------------
// Setting Sources
// --------------------------------------------------------------------------

export type SettingSource = 'user' | 'project'

export type SkillSource = 'programmatic' | 'user' | 'project'

export type SystemPromptPreset = 'default' | 'claude_code'

// --------------------------------------------------------------------------
// Model Info
// --------------------------------------------------------------------------

export interface ModelInfo {
  value: string
  displayName: string
  description: string
  supportsEffort?: boolean
  supportedEffortLevels?: ('low' | 'medium' | 'high' | 'max')[]
  supportsAdaptiveThinking?: boolean
  supportsFastMode?: boolean
}

/**
 * Options for creating an Agent instance.
 *
 * The fields are organized into 7 logical groups (matching the internal config
 * interfaces defined in agent.ts). Each group is marked with a `=== GroupName ===`
 * section comment for discoverability and navigation.
 */
export interface AgentOptions {
  // ===========================================================================
  // === ProviderConfig === (12 fields)
  // LLM provider configuration: model selection, credentials, reasoning, and API tuning.
  // ===========================================================================

  /** LLM model ID. */
  model?: string
  /**
   * API type: 'anthropic-messages' or 'openai-completions'.
   * Falls back to ZERONE_AGENT_API_TYPE env var. Default: 'anthropic-messages'.
   */
  apiType?: import('./providers/types.js').ApiType
  /** API key. Falls back to ZERONE_AGENT_API_KEY env var. */
  apiKey?: string
  /** API base URL override. */
  baseURL?: string
  /**
   * OpenAI path only (issue #142): send legacy `max_tokens` instead of the
   * default `max_completion_tokens`. For older OpenAI-compatible endpoints
   * that reject the new field. Falls back to ZERONE_AGENT_LEGACY_MAX_TOKENS
   * env var ('1'/'true'). Anthropic path unaffected.
   */
  legacyMaxTokens?: boolean
  /** Maximum tokens for responses. */
  maxTokens?: number
  /** Effort level for reasoning. Preset values: 'low' | 'medium' | 'high' | 'xhigh' | 'max'. Custom values passed through as-is. */
  effort?: string
  /** Fallback model if primary is unavailable. */
  fallbackModel?: string
  /** Extended thinking configuration. */
  thinking?: ThinkingConfig
  /** Maximum thinking tokens (deprecated, use thinking.budgetTokens). */
  maxThinkingTokens?: number
  /** Context window size in tokens for the model. Overrides auto-detection from model name. */
  contextWindow?: number
  /** SDK betas to enable. */
  betas?: string[]

  // ===========================================================================
  // === EnvironmentConfig === (9 fields)
  // Execution context: working directory, environment, sandbox, and MCP servers.
  // ===========================================================================

  /** Working directory for file/shell tools. */
  cwd?: string
  /** Environment variables. */
  env?: Record<string, string | undefined>
  /** Environment variables passed to tool subprocesses (Bash, Grep).
   *  Merged with process.env by default; use toolEnvInherit:false to replace entirely. */
  toolEnv?: Record<string, string | undefined>
  /** Whether tool subprocesses inherit process.env (default: true).
   *  - true:  env = { ...process.env, ...(toolEnv ?? {}) }  ← toolEnv overrides
   *  - false: env = toolEnv ?? {}                            ← host fully controls */
  toolEnvInherit?: boolean
  /** Sandbox configuration. */
  sandbox?: SandboxSettings
  /** Additional working directories. */
  additionalDirectories?: string[]
  /** MCP server configurations. */
  mcpServers?: Record<string, McpServerConfig | any> // supports McpSdkServerConfig
  /** Default retry policy for MCP server initialization. Defaults to { maxRetries: 1, timeoutMs: 5000 }. */
  mcpRetryPolicy?: McpRetryPolicy
  /**
   * If true, MCP tools default to eager loading (pre-sub-project-2 behavior).
   * Useful as a global escape hatch when the user doesn't want lazy-loading.
   * Default: false (MCP tools are deferred by default).
   *
   * Per-server `deferred` field on McpServerConfig variants overrides this.
   */
  eagerMcp?: boolean
  /** Strict MCP config validation. */
  strictMcpConfig?: boolean
  /** Maximum request body size in bytes. Defaults to 6MB (6291456). Images are stripped from oldest messages when exceeded. */
  maxRequestBodyBytes?: number
  /** Per-agent tool services for state isolation. Defaults to a fresh DefaultToolServices.
   * Note: a caller-provided ToolServices object shared across Agents intentionally shares
   * its non-cron slots (findTool registry, config) — sharing is caller-controlled; per-Agent
   * isolation of the cron binding is preserved via the copy-on-override combinator. */
  toolServices?: ToolServices
  /**
   * Cron service for the CronCreate/CronDelete/CronList tools (ADR 0005 per-Agent state).
   * When combined with a caller-provided `toolServices`, the Agent builds a per-Agent
   * copy of that object and binds `cron` on the copy — the caller's ToolServices object
   * is never mutated. Null/undefined = cron tools report
   * "Cron service is not initialized."
   */
  cronService?: import('./cron/service.js').CronService
  /**
   * Memory service for the built-in Memory/MemorySearch tools. When present,
   * capability resolution conditionally adds both deferred tools; when absent
   * neither tool is mounted. Combined with caller-provided `toolServices` via
   * the same copy-on-override rule as `cronService` (never mutates the caller's
   * object). Null/undefined = tools report "Memory service is not configured."
   */
  memoryService?: import('./memory/service.js').MemoryService

  // ===========================================================================
  // === SessionConfig === (12 fields)
  // Session management: continuation, persistence, checkpointing, and snapshots.
  // ===========================================================================

  /** Continue the most recent session in cwd. */
  continue?: boolean
  /** Resume a specific session by ID. */
  resume?: string
  /** Fork a session instead of continuing it. */
  forkSession?: boolean
  /** Persist session to disk. */
  persistSession?: boolean
  /** Explicit session ID. */
  sessionId?: string
  /** Enable file checkpointing (for rewindFiles). */
  enableFileCheckpointing?: boolean
  /** Snapshot engine for file system tracking. Advanced — most callers should use enableFileRevert instead. */
  snapshotEngine?: import('./snapshot/index.js').SnapshotEngine
  /**
   * Enable file-level revert. When true, SDK auto-creates and manages a
   * SnapshotEngine internally (defaults to true when git is available).
   * Set to false to disable. Ignored if snapshotEngine is explicitly provided.
   */
  enableFileRevert?: boolean
  /** Timeout for snapshot git operations in milliseconds. Defaults to 5000. */
  snapshotTimeoutMs?: number
  /**
   * Bounded wait for the close() checkpoint, in milliseconds (issue #4).
   * Default 5000. 0 = skip the close checkpoint entirely (no save issued).
   * NaN / Infinity / negative values throw TypeError at construction.
   */
  sessionCloseTimeoutMs?: number
  /** v4 SessionStore (issue #131 P3) — persistence backend; without it the agent does not persist */
  store?: import('./store/session-store.js').SessionStore
  /** v4 WriteCoordinator (issue #131 P3) — defaults to one wrapping `store` */
  coordinator?: import('./store/coordinator.js').WriteCoordinator
  /** v4 ownership (issue #131 P3) — full chain; main agents default to self-root */
  ownership?: import('./store/types.js').SessionOwnership

  // ===========================================================================
  // === PermissionConfig === (5 fields)
  // Access control: tool permission callbacks, modes, and abort controls.
  // ===========================================================================

  /** Permission handler callback. */
  canUseTool?: CanUseToolFn
  /** Permission mode controlling tool approval behavior. */
  permissionMode?: PermissionMode
  /** Permission prompt tool name override. */
  permissionPromptToolName?: string
  /** Abort controller for cancellation. */
  abortController?: AbortController
  /** Abort signal for cancellation. */
  abortSignal?: AbortSignal

  // ===========================================================================
  // === StreamingConfig === (4 fields)
  // Output configuration: streaming, structured output, and format options.
  // ===========================================================================

  /** Whether to include partial streaming events. */
  includePartialMessages?: boolean
  /** Structured output JSON schema. */
  jsonSchema?: Record<string, unknown>
  /** Structured output format. */
  outputFormat?: OutputFormat
  /** Enable prompt suggestions. */
  promptSuggestions?: boolean

  // ===========================================================================
  // === SkillConfig === (6 fields)
  // Skill discovery: setting sources, extra skill directories, and sub-agents.
  // ===========================================================================

  /** Load settings from filesystem. */
  settingSources?: SettingSource[]
  /** Additional user-level skill directories to scan (after default ~/.agents/skills/). */
  extraUserSkillDirs?: string[]
  /**
   * Automatically scan configured skill directories during setup and reloadSkills.
   * Constructor-only. Default: true. When false, settingSources still controls
   * AGENTS.md loading, while automatic skill discovery is skipped and
   * reloadSkills() is a no-op that preserves manually loaded skills.
   */
  autoDiscoverSkills?: boolean
  /** Subagent definitions available to Task/MultiTask. */
  subAgents?: Record<string, AgentDefinition>
  /** Callback emitted when the available skills list changes (e.g. after reloadSkills). */
  onSkillsUpdated?: (event: import('./types.js').SDKSkillsUpdatedMessage) => void

  // ===========================================================================
  // === MiscConfig === (15 fields)
  // Miscellaneous: agent identity, tools, budget, plugins, debug, hooks.
  // ===========================================================================

  /** Agent identifier. Defaults to 'main'. */
  agentId?: string
  /** Main agent definition (prompt, tool/skill allowlists, maxTurns). */
  agent?: AgentDefinition
  /** Caller-provided custom tools, merged with the built-in tool pool. */
  customTools?: ToolDefinition[]
  /** Maximum USD budget per query. */
  maxBudgetUsd?: number
  /** Plugin configurations. */
  plugins?: Array<{ name: string; config?: Record<string, unknown> }>
  /** Debug mode. */
  debug?: boolean
  /** Debug log file. */
  debugFile?: string
  /**
   * Host-provided diagnostics sink (or legacy Logger — auto-adapted: warn
   * degrades to error, cause dropped). Owns ALL SDK diagnostic output:
   * engine/hooks/snapshot/tools/MCP/skills (#78). `logLevel` still controls
   * the default sink's debug/trace filtering.
   */
  logger?: import('./utils/logger.js').Logger | import('./utils/diagnostics.js').DiagnosticsSink
  /**
   * Minimum log level for the default console logger.
   * Default: 'debug' (silent — only `error` prints; tool metadata and
   * redacted input previews are visible only at 'trace').
   * Use 'trace' to include tool-start metadata + redacted input previews.
   */
  logLevel?: import('./utils/logger.js').LogLevel
  /** Tool-specific configuration. */
  toolConfig?: Record<string, unknown>
  /** Extra CLI arguments. */
  extraArgs?: Record<string, string | null>
  /** Hook configurations. */
  hooks?: Record<string, Array<{
    matcher?: string
    hooks: Array<(input: any, toolUseId: string, context: { signal: AbortSignal }) => Promise<any>>
    timeout?: number
  }>>
  /** Maximum number of user queries to include in LLM context.
   *  A "query" = one fresh user input + the complete assistant response
   *  (including any intermediate tool_use/tool_result loops).
   *  Session transcript still persists full history; only the API call
   *  is truncated. Undefined = no limit (current behavior). */
  maxSessionQueries?: number
  /**
   * Retention window for AUTOMATIC token-threshold compaction: how many
   * recent real user queries survive verbatim (not summarized). Same meaning
   * as the `protectedQueries` argument of `Agent.compactStream()`. Default: 4.
   *
   * Applies ONLY to the automatic path; explicit `compact()` / `compactStream()`
   * arguments take precedence when passed. The `maxSessionQueries` halved
   * compaction keeps its own formula. Must be a positive integer (validated at
   * construction). The just-submitted query does not consume a boundary slot.
   *
   * Host example — sub-1M-context models (e.g. 256K) keep post-compaction
   * occupancy low with 2; at 1M+ context the default 4 is appropriate.
   */
  autoCompactionProtectedQueries?: number
  /**
   * Queries within the automatic-compaction protected tail that keep FULL
   * tool_result payloads; oversized tool results outside this window are
   * cleared at compaction time. Same meaning as the `toolProtectedQueries`
   * argument of `Agent.compactStream()`. Default: 2. Positive integer
   * (validated at construction). The pending user query occupies one slot.
   */
  autoCompactionToolProtectedQueries?: number
}

export interface QueryResult {
  /** Final text output from the assistant.
   *  When `is_error` is true this may contain PARTIAL output collected before
   *  the failure (or be empty if the error happened before any text). */
  text: string
  /** Token usage */
  usage: TokenUsage
  /** Number of agentic turns */
  num_turns: number
  /** Duration in milliseconds */
  duration_ms: number
  /** All conversation messages */
  messages: Message[]
  /**
   * True when the engine reported an error result instead of a successful
   * completion (provider failure such as a 429/auth/connection error, hook
   * block, max turns, max budget, ...). Undefined/false on success.
   *
   * Callers MUST check this field — without it a failed prompt() previously
   * looked identical to a successful empty answer. See issue #28.
   */
  is_error?: boolean
  /**
   * Error identity, preserved from the engine result event. The structured
   * classification (e.g. 'rate_limit', 'auth', 'connection') when available;
   * otherwise the error subtype (e.g. 'error_during_execution',
   * 'error_max_turns').
   */
  error_type?: string
  /** Human-readable error messages reported by the engine. */
  errors?: string[]
}

// --------------------------------------------------------------------------
// Query Engine Types
// --------------------------------------------------------------------------

export interface QueryEngineConfig {
  /** Runtime-global environment shared by every agent in the session (issue #72). */
  runtime: RuntimeEnvironment
  /** The agent's effective capabilities, resolved once by resolveAgent */
  resolved: ResolvedAgent
  /** Subagent definitions available to Task/MultiTask */
  subAgents?: Record<string, AgentDefinition>
  /** Agent identifier for memory isolation */
  agentId: string
  maxTurns: number
  maxBudgetUsd?: number
  thinking?: ThinkingConfig
  jsonSchema?: Record<string, unknown>
  canUseTool: CanUseToolFn
  includePartialMessages: boolean
  abortSignal?: AbortSignal
  /** Hook registry for lifecycle events */
  hookRegistry?: import('./hooks.js').HookRegistry
  /** Session ID for hook context */
  sessionId?: string
  /**
   * v4 SessionStore (issue #131 P3): engine todo reads (per-turn reminder
   * injection, terminal cleanup) go through this backend only — never
   * hardcoded files. Optional — without it the engine skips todo features.
   */
  store?: import('./store/session-store.js').SessionStore
  /** v4 WriteCoordinator (issue #131 P3) — engine todo writes (terminal cleanup). */
  coordinator?: import('./store/coordinator.js').WriteCoordinator
  /** v4 ownership of the OWNING agent (issue #131 P3 R2) — Task/MultiTask derive child ownership from it. */
  ownership?: import('./store/types.js').SessionOwnership
  /** Context window size in tokens for the model. Overrides auto-detection from model name. */
  contextWindow?: number
  /** Maximum request body size in bytes. Images are stripped from oldest messages when exceeded. */
  maxRequestBodyBytes?: number
  /** Maximum user queries to send to LLM. See AgentOptions.maxSessionQueries. */
  maxSessionQueries?: number
  /** Retained protected queries for AUTOMATIC token-threshold compaction. See AgentOptions.autoCompactionProtectedQueries. */
  autoCompactionProtectedQueries?: number
  /** Queries within the automatic-compaction tail keeping FULL tool_result payloads. See AgentOptions.autoCompactionToolProtectedQueries. */
  autoCompactionToolProtectedQueries?: number
  /** Effort level for reasoning. See AgentOptions.effort. */
  effort?: string
  /** Snapshot engine for file system tracking (enables file revert). Optional. */
  snapshotEngine?: import('./snapshot/index.js').SnapshotEngine
  /** Maximum number of retries for streaming LLM calls on disconnect/overload. Default: 5. */
  maxStreamRetries?: number
  /**
   * Host-provided logger. When set, replaces the default console logger
   * (and `logLevel` is ignored — the host logger controls its own level).
   */
  logger?: import('./utils/logger.js').Logger
  /**
   * Minimum log level for the default console logger.
   * Default: 'debug' (silent — only `error` prints). Use 'trace' to
   * include tool-start metadata + redacted input previews.
   */
  logLevel?: import('./utils/logger.js').LogLevel
}

/**
 * Serializable snapshot of engine state for revert support.
 */
export interface EngineSnapshot {
  messages: NormalizedMessageParam[]
  totalUsage: TokenUsage
  totalCost: number
  turnCount: number
  fileSnapshot?: string
}
