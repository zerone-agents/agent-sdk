/**
 * Agent - High-level API
 *
 * Provides createAgent() and query() interfaces compatible with
 * @zerone-agent/agent-sdk.
 *
 * Usage:
 *   import { createAgent } from '@zerone-agent/agent-sdk'
 *   const agent = createAgent({ model: 'claude-sonnet-4-6' })
 *   for await (const event of agent.query('Hello')) { ... }
 *
 *   // OpenAI-compatible models
 *   const agent = createAgent({
 *     apiType: 'openai-completions',
 *     model: 'gpt-4o',
 *     apiKey: 'sk-...',
 *     baseURL: 'https://api.openai.com/v1',
 *   })
 */

import type {
  AgentOptions,
  AgentDefinition,
  AgentCapabilities,
  RuntimeEnvironment,
  QueryResult,
  SDKMessage,
  SDKCompactMessage,
  ToolDefinition,
  CanUseToolFn,
  Message,
  PermissionMode,
  McpServerConfig,
  AgentInput,
  TokenUsage,
  SDKImageStripChange,
} from './types.js'
import { QueryEngine } from './engine.js'
import { resolveAgent } from './resolve-agent.js'
import { type MCPConnection } from './mcp/client.js'
import { acquireMCPConnection } from './mcp/pool.js'
import { isSdkServerConfig } from './sdk-mcp-server.js'
import { resolveTransportKind } from './mcp/client.js'
import { adaptToDiagnosticsSink, createDiagnosticsSink, sanitizeLogField, stableErrorType, type DiagnosticsSink } from './utils/diagnostics.js'
import { CoordinatorUnknownError, WriteCoordinator } from './store/coordinator.js'
import { CommittedMessageIndex } from './store/index-map.js'
import { prepareOperation } from './store/prepare.js'
import { planAndCommitCompact } from './store/compact-commit.js'
import { buildReviseContext } from './store/session-manager.js'
import { canonicalJSON } from './store/fingerprint.js'
import type { MessageRecord, NewRecord, SessionOwnership, PreparedOperation, OperationReceipt } from './store/types.js'
import { OwnershipMismatchError, SessionConflictError, SessionNotFoundError, SessionCloseTimeoutError, type CheckpointCompletion } from './store/errors.js'
import type { SessionMetadata } from './session.js'
import { SnapshotEngine } from './snapshot/index.js'
import { isGitAvailable } from './snapshot/git-detector.js'
import { createHookRegistry, type HookRegistry, type HookEvent, type HookInput, type HookOutput } from './hooks.js'
import { loadSkillsFromFilesystem, SkillRegistry, defaultRegistry, registerSkill as registryRegisterSkill, unregisterSkill as registryUnregisterSkill } from './skills/index.js'
import type { SkillDefinition } from './skills/types.js'
import { createProvider, type LLMProvider, type ApiType } from './providers/index.js'
import type { NormalizedContentBlock, NormalizedMessageParam } from './providers/types.js'
import { DEFAULT_MAX_TOKENS } from './engine.js'
import { type AutoCompactState } from './utils/compact.js'
import { compactMessagesStream } from './compact-messages.js'
import { resolveSubprocessEnv } from './utils/subprocess-env.js'
import { resolveToolServices } from './tools/services.js'
import type { ToolServices } from './tools/services.js'
import { DefaultToolServices } from './tools/default-services.js'

/** Per-query overrides: AgentOptions plus ad-hoc capability filters layered on the agent definition. */
/**
 * Per-query overrides. NOTE (#78 R5): `logger` here is the PRE-EXISTING
 * engine-scoped query logger — it receives only that query's engine /
 * tool-executor output, exactly as before #78. The agent-wide diagnostics
 * sink is a separate, construction-only concept (`AgentOptions.logger`);
 * a query-level logger never re-binds it.
 */
export type QueryOverrides = Partial<Omit<AgentOptions, 'autoDiscoverSkills'>> & {
  allowedTools?: string[]
  disallowedTools?: string[]
  availableSkills?: string[]
}

/**
 * #98: strip keys whose value is explicitly `undefined` before spreading
 * overrides over cfg. JS object spread keeps `undefined` values as PRESENT
 * keys, so `{...{a:3}, ...{a:undefined}}` silently clobbers cfg's 3 — a
 * runtime-style caller whose payload merely lacks a field (destructured as
 * undefined) would disable the configured value with no warning. Only real
 * values are kept as deliberate overrides; `undefined` means "not provided".
 */
function omitUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) return {}
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => value !== undefined),
  ) as Partial<T>
}

// --------------------------------------------------------------------------
// Internal config groups (Task 16: organize 55 AgentOptions fields into 7 groups)
// --------------------------------------------------------------------------

/** LLM provider configuration */
interface ProviderConfig {
  model?: string
  apiType?: ApiType
  apiKey?: string
  baseURL?: string
  legacyMaxTokens?: boolean
  maxTokens?: number
  effort?: string
  fallbackModel?: string
  thinking?: import('./types.js').ThinkingConfig
  maxThinkingTokens?: number
  contextWindow?: number
  betas?: string[]
}

/** Environment and execution context */
interface EnvironmentConfig {
  cwd?: string
  env?: Record<string, string | undefined>
  toolEnv?: Record<string, string | undefined>
  toolEnvInherit?: boolean
  sandbox?: import('./types.js').SandboxSettings
  additionalDirectories?: string[]
  mcpServers?: Record<string, import('./types.js').McpServerConfig | any>
  mcpRetryPolicy?: import('./types.js').McpRetryPolicy
  strictMcpConfig?: boolean
  maxRequestBodyBytes?: number
}

/** Session management and persistence */
interface SessionConfig {
  continue?: boolean
  resume?: string
  forkSession?: boolean
  persistSession?: boolean
  sessionId?: string
  enableFileCheckpointing?: boolean
  snapshotEngine?: import('./snapshot/index.js').SnapshotEngine
  enableFileRevert?: boolean
  snapshotTimeoutMs?: number
  sessionCloseTimeoutMs?: number
  /** v4 SessionStore (issue #131 P3) — persistence backend; without it the agent does not persist */
  store?: import('./store/session-store.js').SessionStore
  /** v4 WriteCoordinator (issue #131 P3) — defaults to one wrapping `store` */
  coordinator?: import('./store/coordinator.js').WriteCoordinator
  /** v4 ownership (issue #131 P3) — background agents must set rootSessionId explicitly */
  ownership?: { rootSessionId: string }
}

/** Permission and access control */
interface PermissionConfig {
  canUseTool?: import('./types.js').CanUseToolFn
  permissionMode?: import('./types.js').PermissionMode
  permissionPromptToolName?: string
  abortController?: AbortController
  abortSignal?: AbortSignal
}

/** Streaming and output configuration */
interface StreamingConfig {
  includePartialMessages?: boolean
  jsonSchema?: Record<string, unknown>
  outputFormat?: import('./types.js').OutputFormat
  promptSuggestions?: boolean
}

/** Skill discovery and management */
interface SkillConfig {
  settingSources?: import('./types.js').SettingSource[]
  extraUserSkillDirs?: string[]
  subAgents?: Record<string, AgentDefinition>
  onSkillsUpdated?: (event: import('./types.js').SDKSkillsUpdatedMessage) => void
}

/** Miscellaneous configuration */
interface MiscConfig {
  agentId?: string
  agent?: AgentDefinition
  customTools?: ToolDefinition[]
  maxBudgetUsd?: number
  plugins?: Array<{ name: string; config?: Record<string, unknown> }>
  debug?: boolean
  debugFile?: string
  toolConfig?: Record<string, unknown>
  extraArgs?: Record<string, string | null>
  hooks?: Record<string, Array<{
    matcher?: string
    hooks: Array<(input: any, toolUseId: string, context: { signal: AbortSignal }) => Promise<any>>
    timeout?: number
  }>>
  maxSessionQueries?: number
  cronService?: import('./cron/service.js').CronService
  /** Memory service for the built-in Memory/MemorySearch tools (see AgentOptions.memoryService). */
  memoryService?: import('./memory/service.js').MemoryService
}

// --------------------------------------------------------------------------
// Agent class
// --------------------------------------------------------------------------

/** Parse a boolean-ish env value: '1'/'true' → true, '0'/'false' → false, anything else → undefined. */
function parseEnvBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const v = value.trim().toLowerCase()
  if (v === '1' || v === 'true') return true
  if (v === '0' || v === 'false') return false
  return undefined
}

export class Agent {
  private cfg: AgentOptions
  private toolPool: ToolDefinition[]
  private modelId: string
  private apiType: ApiType
  private apiCredentials: { key?: string; baseUrl?: string; legacyMaxTokens?: boolean }
  private provider: LLMProvider
  private mcpLinks: MCPConnection[] = []
  private history: NormalizedMessageParam[] = []
  private messageLog: Message[] = []
  private setupDone: Promise<void>
  private sid: string
  private abortCtrl: AbortController | null = null
  private currentEngine: QueryEngine | null = null
  /**
   * Per-Agent ToolServices base (ADR 0005). Cached so the FindTool registry
   * identity — and with it `findTool.activatedTools` — survives across
   * queries when the host passes no explicit toolServices. Without this
   * cache, buildRuntime() → resolveToolServices() would mint a fresh
   * DefaultToolServices per query, silently discarding lazy-load activations
   * between queries.
   */
  private baseToolServices: ToolServices | null = null

  /** Session-owned services (issue #115): get-or-init. `baseToolServices` stays
   * null until first use, so setup()-time restore must go through here, never
   * through direct field access. */
  private effectiveBaseServices(): ToolServices {
    return this.cfg.toolServices ?? (this.baseToolServices ??= new DefaultToolServices())
  }

  /** Snapshot of the session-owned activation set for persistence (issue #115).
   * Single source shared by ALL saveSession call sites. */
  private activatedToolsSnapshot(): string[] {
    return [...this.effectiveBaseServices().findTool.activatedTools]
  }
  private hookRegistry: HookRegistry
  private sink: DiagnosticsSink
  private lastInputTokens = 0
  private lastOutputTokens = 0
  /** Optimistic-concurrency revision of the persisted session; null = not yet persisted (issue #4). */
  private sessionRevision: number | null = null
  /** Stable creation time: minted once at construction, overwritten on resume (issue #4). */
  private sessionCreatedAt: string
  /** Stable session tag: captured on resume, preserved by every checkpoint (issue #4 review). */
  private sessionTag?: string | null

  // ── v4 SessionStore fields (issue #131 P3) ──
  private v4store: import('./store/session-store.js').SessionStore | null = null
  private v4coordinator: import('./store/coordinator.js').WriteCoordinator | null = null
  private v4Index: import('./store/index-map.js').CommittedMessageIndex | null = null
  private v4Revision = 0
  /** R2：完整 ownership（root/parent/toolUseId）——自登记与子代理传播共用。 */
  private v4Ownership: SessionOwnership = { rootSessionId: '' }
  private rootSessionId = ''
  private engineCompactRevision?: number
  private v4Registered = false
  /** R16：在途 checkpoint prepared——close 超时时作为恢复句柄暴露（query/retry 同一操作）。 */
  private inFlightCheckpointPrepared?: PreparedOperation
  /** #195 review: full accepted-input operation (register + checkpoint); close tracks this same entry. */
  private pendingAcceptedInput?: {
    promise: Promise<OperationReceipt | undefined>
    attempt: { prepared?: PreparedOperation }
  }
  /** True when local rollback history must be replaced from durable store before the next operation. */
  private historyResyncRequired = false
  /**
   * Prepared handles whose commit outcome was unknown. Handles stay tracked even
   * after a not-committed query because the host may still retry the exact handle
   * later; store CAS prevents a stale retry from overwriting a newer revision.
   */
  private readonly pendingUnknownWrites: Array<{
    operationId: string
    kind: PreparedOperation['kind']
    /** CAS premise for transcript operations; omitted for premise-free register. */
    expectedRevision?: number | null
  }> = []

  /** Per-agent skill registry: defaultRegistry (programmatic) as base + own filesystem overlay. */
  readonly skillRegistry = new SkillRegistry(defaultRegistry)

  /** issue #122 + review P2: retention counts are host-facing — reject garbage
   *  at BOTH entry points (construction and per-query override merge).
   *  Otherwise #92 semantics silently degrade auto-compaction to
   *  fully-clearable at trigger time, summarizing the whole protected window. */
  private validateAutoCompactionRetention(opts: AgentOptions): void {
    for (const [field, value] of [
      ['autoCompactionProtectedQueries', opts.autoCompactionProtectedQueries],
      ['autoCompactionToolProtectedQueries', opts.autoCompactionToolProtectedQueries],
    ] as Array<[string, number | undefined]>) {
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new TypeError(`AgentOptions.${field} must be a positive integer, got ${value}.`)
      }
    }
  }

  constructor(options: AgentOptions = {}) {
    // Shallow copy to avoid mutating caller's object
    this.cfg = { ...options }

    this.validateAutoCompactionRetention(this.cfg)

    // Merge credentials from options.env map, direct options, and process.env
    this.apiCredentials = this.pickCredentials()
    this.modelId = this.cfg.model ?? this.readEnv('ZERONE_AGENT_MODEL') ?? 'claude-sonnet-4-6'
    this.sid = this.cfg.sessionId ?? crypto.randomUUID()

    // Session storage binding (issue #4): one-shot at construction.
    if (this.cfg.sessionCloseTimeoutMs !== undefined) {
      const t = this.cfg.sessionCloseTimeoutMs
      if (typeof t !== 'number' || Number.isNaN(t) || !Number.isFinite(t) || t < 0) {
        throw new TypeError(
          `AgentOptions.sessionCloseTimeoutMs must be a non-negative finite number, got ${String(this.cfg.sessionCloseTimeoutMs)}`,
        )
      }
    }
    // ── v4 SessionStore wiring (issue #131 P3) ──
    this.v4store = this.cfg.store ?? null
    this.v4coordinator = this.cfg.coordinator
      ?? (this.v4store ? new WriteCoordinator({ store: this.v4store }) : null)
    this.v4Index = null  // built on first write or resume
    this.v4Revision = 0
    // R2：完整 ownership——主代理默认自 root；后台代理经 Task/spawn 预登记携带全链
    this.v4Ownership = this.cfg.ownership ?? { rootSessionId: this.sid }
    this.rootSessionId = this.v4Ownership.rootSessionId
    this.engineCompactRevision = undefined

    this.sessionCreatedAt = new Date().toISOString()

    // Resolve API type
    this.apiType = this.resolveApiType()

    // Create LLM provider
    // #78: one adapted sink owns ALL agent diagnostics (engine/hooks/
    // snapshot/tools/MCP/skills). Plain Loggers degrade (warn→error, cause
    // dropped); logLevel drives the default sink's debug/trace filtering.
    // Initialized before every consumer (provider/hooks/snapshot/resolve).
    this.sink = adaptToDiagnosticsSink(
      this.cfg.logger ?? createDiagnosticsSink({ level: this.cfg.logLevel }),
    )

    this.provider = createProvider(this.apiType, {
      apiKey: this.apiCredentials.key,
      baseURL: this.apiCredentials.baseUrl,
      diagnostics: this.sink,
      legacyMaxTokens: this.apiCredentials.legacyMaxTokens, // #142
    })

    // Build hook registry from options
    this.hookRegistry = createHookRegistry(undefined, this.sink)
    if (this.cfg.hooks) {
      // Convert AgentOptions hooks format to HookConfig
      for (const [event, defs] of Object.entries(this.cfg.hooks)) {
        for (const def of defs) {
          for (const handler of def.hooks) {
            this.hookRegistry.register(event as any, {
              matcher: def.matcher,
              timeout: def.timeout,
              handler: async (input) => {
                const result = await handler(input, input.toolUseId || '', {
                  signal: this.abortCtrl?.signal || new AbortController().signal,
                })
                return result || undefined
              },
            })
          }
        }
      }
    }

    // Tool pool starts empty; setup() collects MCP tools into it.
    // Base + custom tools are assembled per-query by resolveAgent (via env).
    this.toolPool = []

    // Kick off async setup (MCP connections, agent registration, session resume)
    this.setupDone = this.setup()
  }

  /**
   * Resolve API type from options, env, or model name heuristic.
   */
  private resolveApiType(): ApiType {
    // Explicit option
    if (this.cfg.apiType) return this.cfg.apiType

    // Env var
    const envType =
      this.cfg.env?.ZERONE_AGENT_API_TYPE ??
      this.readEnv('ZERONE_AGENT_API_TYPE')
    if (envType === 'openai-completions' || envType === 'anthropic-messages') {
      return envType
    }

    // Heuristic from model name
    const model = this.modelId.toLowerCase()
    if (
      model.includes('gpt-') ||
      model.includes('o1') ||
      model.includes('o3') ||
      model.includes('o4') ||
      model.includes('deepseek') ||
      model.includes('qwen') ||
      model.includes('yi-') ||
      model.includes('glm') ||
      model.includes('mistral') ||
      model.includes('gemma')
    ) {
      return 'openai-completions'
    }

    return 'anthropic-messages'
  }

  /** Pick API key and base URL from options or ZERONE_AGENT_* env vars. */
  private pickCredentials(): { key?: string; baseUrl?: string; legacyMaxTokens?: boolean } {
    const envMap = this.cfg.env
    return {
      key:
        this.cfg.apiKey ??
        envMap?.ZERONE_AGENT_API_KEY ??
        envMap?.ZERONE_AGENT_AUTH_TOKEN ??
        this.readEnv('ZERONE_AGENT_API_KEY') ??
        this.readEnv('ZERONE_AGENT_AUTH_TOKEN'),
      baseUrl:
        this.cfg.baseURL ??
        envMap?.ZERONE_AGENT_BASE_URL ??
        this.readEnv('ZERONE_AGENT_BASE_URL'),
      legacyMaxTokens:
        this.cfg.legacyMaxTokens ??
        parseEnvBool(envMap?.ZERONE_AGENT_LEGACY_MAX_TOKENS) ??
        parseEnvBool(this.readEnv('ZERONE_AGENT_LEGACY_MAX_TOKENS')),
    }
  }

  /** Read a value from process.env (returns undefined if missing). */
  private readEnv(key: string): string | undefined {
    return process.env[key] || undefined
  }  /** Extract provider configuration from options */
  private extractProviderConfig(opts: AgentOptions): ProviderConfig {
    return {
      model: opts.model,
      apiType: opts.apiType,
      apiKey: opts.apiKey,
      baseURL: opts.baseURL,
      legacyMaxTokens: opts.legacyMaxTokens, // #142
      maxTokens: opts.maxTokens,
      effort: opts.effort,
      fallbackModel: opts.fallbackModel,
      thinking: opts.thinking,
      maxThinkingTokens: opts.maxThinkingTokens,
      contextWindow: opts.contextWindow,
      betas: opts.betas,
    }
  }

  /** Extract environment configuration from options */
  private extractEnvironmentConfig(opts: AgentOptions): EnvironmentConfig {
    return {
      cwd: opts.cwd,
      env: opts.env,
      toolEnv: opts.toolEnv,
      toolEnvInherit: opts.toolEnvInherit,
      sandbox: opts.sandbox,
      additionalDirectories: opts.additionalDirectories,
      mcpServers: opts.mcpServers,
      mcpRetryPolicy: opts.mcpRetryPolicy,
      strictMcpConfig: opts.strictMcpConfig,
      maxRequestBodyBytes: opts.maxRequestBodyBytes,
    }
  }

  /** Extract session configuration from options */
  private extractSessionConfig(opts: AgentOptions): SessionConfig {
    return {
      continue: opts.continue,
      resume: opts.resume,
      forkSession: opts.forkSession,
      persistSession: opts.persistSession,
      sessionId: opts.sessionId,
      enableFileCheckpointing: opts.enableFileCheckpointing,
      snapshotEngine: opts.snapshotEngine,
      enableFileRevert: opts.enableFileRevert,
      snapshotTimeoutMs: opts.snapshotTimeoutMs,
    }
  }

  /** Extract permission configuration from options */
  private extractPermissionConfig(opts: AgentOptions): PermissionConfig {
    return {
      canUseTool: opts.canUseTool,
      permissionMode: opts.permissionMode,
      permissionPromptToolName: opts.permissionPromptToolName,
      abortController: opts.abortController,
      abortSignal: opts.abortSignal,
    }
  }

  /** Extract streaming configuration from options */
  private extractStreamingConfig(opts: AgentOptions): StreamingConfig {
    return {
      includePartialMessages: opts.includePartialMessages,
      jsonSchema: opts.jsonSchema,
      outputFormat: opts.outputFormat,
      promptSuggestions: opts.promptSuggestions,
    }
  }

  /** Extract skill configuration from options */
  private extractSkillConfig(opts: AgentOptions): SkillConfig {
    return {
      settingSources: opts.settingSources,
      extraUserSkillDirs: opts.extraUserSkillDirs,
      subAgents: opts.subAgents,
      onSkillsUpdated: opts.onSkillsUpdated,
    }
  }

  /** Extract miscellaneous configuration from options */
  private extractMiscConfig(opts: AgentOptions): MiscConfig {
    return {
      agentId: opts.agentId,
      agent: opts.agent,
      customTools: opts.customTools,
      maxBudgetUsd: opts.maxBudgetUsd,
      plugins: opts.plugins,
      debug: opts.debug,
      debugFile: opts.debugFile,
      toolConfig: opts.toolConfig,
      extraArgs: opts.extraArgs,
      hooks: opts.hooks,
      maxSessionQueries: opts.maxSessionQueries,
      cronService: opts.cronService,
      memoryService: opts.memoryService,
    }
  }

  /** Build the Runtime-global environment shared by every agent in this session (issue #72). */
  private buildRuntime(opts: AgentOptions, provider: LLMProvider): RuntimeEnvironment {
    // Extract fields into logical groups (Task 16+17)
    const providerConfig = this.extractProviderConfig(opts)
    const envConfig = this.extractEnvironmentConfig(opts)
    const skillConfig = this.extractSkillConfig(opts)
    const miscConfig = this.extractMiscConfig(opts)

    // Per-agent tool services (ADR 0005). Precedence: an explicit
    // `cronService`/`memoryService` option wins and is combined into a fresh
    // per-Agent COPY — the caller's ToolServices object is never mutated, so
    // Agents sharing one container keep independent cron/memory bindings.
    // Without any override the caller's object (or a fresh default) is used
    // as-is.
    //
    // The default (host passes no toolServices) is CACHED per Agent (see
    // baseToolServices): buildRuntime runs on every query, and a fresh
    // DefaultToolServices per query would reset findTool.activatedTools —
    // FindTool activations would silently vanish for the next query even
    // though the engine treats them as session-scoped.
    const baseServices = opts.toolServices ?? this.effectiveBaseServices()
    // issue #115: the session owns the activation set. resolveToolServices may
    // return the HOST's object as-is (services.ts:142 — no cron/memory override),
    // so always wrap in a fresh copy and wire findTool to the session registry:
    // per-query overrides never swap the activation set away, and the host
    // object is never mutated (it may be shared with other Agents).
    const toolServices = {
      ...resolveToolServices(baseServices, miscConfig.cronService, miscConfig.memoryService),
      findTool: this.effectiveBaseServices().findTool,
    }

    return {
      provider,
      model: providerConfig.model || this.modelId,
      maxTokens: providerConfig.maxTokens ?? DEFAULT_MAX_TOKENS,
      cwd: envConfig.cwd || process.cwd(),
      settingSources: skillConfig.settingSources,
      toolServices,
      subprocessEnv: resolveSubprocessEnv({
        toolEnv: envConfig.toolEnv,
        toolEnvInherit: envConfig.toolEnvInherit,
      }),
    }
  }

  /** The root (main) agent definition; a permissive default when none is configured. */
  private rootDefinition(opts: AgentOptions): AgentDefinition {
    return opts.agent ?? { description: 'Main agent', prompt: '' }
  }

  /**
   * Async initialization: connect MCP servers, register agents, resume sessions.
   */
  private async setup(): Promise<void> {
    // Connect MCP servers (supports stdio, SSE, HTTP, and in-process SDK servers)
    if (this.cfg.mcpServers) {
      // Global deferred default: true (deferred) when eagerMcp is unset/false;
      // false (eager) when eagerMcp is true. Per-server `deferred` overrides.
      const globalDefault = !this.cfg.eagerMcp

      for (const [name, config] of Object.entries(this.cfg.mcpServers)) {
        try {
          if (isSdkServerConfig(config)) {
            // In-process SDK MCP server. Compute per-server default and apply
            // OR-relation per tool: tool.deferred ?? serverDefault.
            const serverDefault = config.deferred ?? globalDefault
            const toolsWithDeferred = config.tools.map((t) => ({
              ...t,
              deferred: t.deferred ?? serverDefault,
            }))
            this.toolPool = [...this.toolPool, ...toolsWithDeferred]
          } else {
            // External MCP server. Resolve undefined to global default before
            // passing to acquireMCPConnection — that resolved boolean flows
            // through to createMCPToolDefinition via pool.ts.
            const resolvedConfig: McpServerConfig = {
              ...config,
              deferred: config.deferred ?? globalDefault,
              retryPolicy: {
                maxRetries: config.retryPolicy?.maxRetries ?? this.cfg.mcpRetryPolicy?.maxRetries ?? 1,
                timeoutMs: config.retryPolicy?.timeoutMs ?? this.cfg.mcpRetryPolicy?.timeoutMs ?? 5000,
              },
              // For stdio servers, default `cwd` to the Agent workspace so
              // relative executables and relative args resolve against the
              // agent's cwd rather than the host process's. Explicit server
              // `cwd` always wins; non-stdio transports are not affected.
              // See issue #14 (stdio working-directory base).
              ...(resolveTransportKind(config) === 'stdio' && config.cwd === undefined && this.cfg.cwd
                ? { cwd: this.cfg.cwd }
                : {}),
            }
            const connection = await acquireMCPConnection(name, resolvedConfig, {
              timeoutMs: resolvedConfig.retryPolicy?.timeoutMs,
              signal: this.cfg.abortSignal,
            })
            this.mcpLinks.push(connection)

            if (connection.status === 'connected' && connection.tools.length > 0) {
              this.toolPool = [...this.toolPool, ...connection.tools]
            } else if (connection.error) {
              this.sink.warn('[MCP] Skipped server', {
                server: sanitizeLogField(name),
                errorType: stableErrorType(connection.error),
              }, connection.error)
            }
          }
        } catch (err: any) {
          this.sink.error('[MCP] Failed to connect to server', {
            server: sanitizeLogField(name),
            errorType: stableErrorType(err),
          }, err)
        }
      }
    }

    // Resume or continue session
    if (this.cfg.resume) {
      // ── v4 path (issue #131 P3) ──
      if (this.v4store && this.v4coordinator) {
        const state = await this.v4store.loadSession(this.cfg.resume)
        if (!state) {
          throw new SessionNotFoundError(this.cfg.resume)
        }
        this.sid = this.cfg.resume
        // #191: persisted ownership is authoritative. Preserve the complete
        // root/parent/tool-use chain instead of rebuilding a self-root from
        // the resumed session id; conflicting explicit input fails fast.
        const persistedOwnership = state.ownership
        if (this.cfg.ownership) {
          const explicit = this.cfg.ownership
          if (
            explicit.rootSessionId !== persistedOwnership.rootSessionId ||
            explicit.parentSessionId !== persistedOwnership.parentSessionId ||
            explicit.parentToolUseId !== persistedOwnership.parentToolUseId
          ) {
            throw new OwnershipMismatchError(
              `session ${this.sid} ownership does not match persisted ownership`,
            )
          }
        }
        this.v4Ownership = persistedOwnership
        this.rootSessionId = persistedOwnership.rootSessionId
        // issue #145：register-only/todos-only（branches=[]）resume → 空历史起步——
        // currentBranchId 为空串（非实体分支），不得对其查询上下文
        this.history = state.branches.length > 0
          ? await this.v4store.loadContext(this.sid, state.currentBranchId)
          : []
        this.v4Index = await CommittedMessageIndex.rebuild(this.v4store, this.sid, state.currentBranchId || 'b1')
        this.v4Revision = state.revision
        this.sessionRevision = state.revision
        this.v4Registered = true  // resume implies the session already exists (registered)
        // Resume from a resolved setup — clear engine compact tracking
        this.engineCompactRevision = undefined
        // issue #115: restore deferred activations into the session-owned
        // registry (unfiltered — availability is re-derived per turn by the
        // engine's activatedTools ∩ deferredTools intersection).
        const activated = state.metadata.activatedTools
        if (Array.isArray(activated)) {
          const registry = this.effectiveBaseServices().findTool
          for (const name of activated) {
            if (typeof name === 'string') registry.activatedTools.add(name)
          }
        }
      } else {
        // v3 retired (issue #131 P3): resume requires the v4 store — a silent
        // fresh session would leave the host's session mapping pointing at a
        // session that never resumes its history.
        throw new TypeError('resume requires AgentOptions.store (v4 SessionStore, issue #131)')
      }
    }

    // Common per-Agent initialization must also run after a successful v4
    // resume: filesystem skills and SnapshotEngine are runtime state, not
    // session state (issue #184).

    // Auto-create SnapshotEngine if file revert is enabled (default: auto-detect git)
    if (!this.cfg.snapshotEngine && this.cfg.enableFileRevert !== false) {
      const hasGit = await isGitAvailable()
      if (hasGit) {
        const worktree = this.cfg.cwd || process.cwd()
        this.cfg.snapshotEngine = new SnapshotEngine({
          worktree,
          timeoutMs: this.cfg.snapshotTimeoutMs,
          signal: this.cfg.abortSignal,
          diagnostics: this.sink,
        })
        await this.cfg.snapshotEngine.init()
      }
    }

    // Load filesystem skills if automatic discovery is enabled and settingSources is configured
    if (this.cfg.autoDiscoverSkills !== false && this.cfg.settingSources && this.cfg.settingSources.length > 0) {
      try {
        const cwd = this.cfg.cwd ?? process.cwd()
        await loadSkillsFromFilesystem(cwd, this.cfg.settingSources, {
          extraUserSkillDirs: this.cfg.extraUserSkillDirs,
        }, this.skillRegistry)
      } catch (error) {
        // Don't fail agent startup
        this.sink.error('Failed to load filesystem skills', { errorType: stableErrorType(error) }, error)
      }
    }
  }

  /**
   * Run a query with streaming events.
   *
   * Accepts `AgentInput`: a plain string, or rich content blocks
   * (`ContentBlockParam[]`, e.g. text + images) — see issue #60.
   */
  async *query(
    prompt: AgentInput,
    overrides?: QueryOverrides,
  ): AsyncGenerator<SDKMessage, void> {
    // Snapshot rich input at the public boundary (issue #60 review): callers
    // may mutate the blocks array mid-flight; the messageLog projection and
    // everything downstream must record the content as submitted. Engine's
    // submitMessage snapshots again for direct QueryEngine consumers — each
    // public boundary owns its input integrity. Strings are immutable and
    // skip the copy.
    const input = typeof prompt === 'string' ? prompt : structuredClone(prompt)
    yield* this.runQuery({ kind: 'user', input }, overrides)
  }

  /**
   * Continue the existing conversation query without appending a fake user
   * message to engine history, `messageLog`, or persisted checkpoints, and
   * without emitting a `{ type: 'user' }` input receipt event.
   */
  async *continueQuery(
    options?: { reminder?: string; overrides?: QueryOverrides },
  ): AsyncGenerator<SDKMessage, void> {
    yield* this.runQuery({ kind: 'continue', reminder: options?.reminder }, options?.overrides)
  }

  private async *runQuery(
    mode: { kind: 'user'; input: AgentInput } | { kind: 'continue'; reminder?: string },
    overrides?: QueryOverrides,
  ): AsyncGenerator<SDKMessage, void> {
    await this.setupDone

    const opts = { ...this.cfg, ...omitUndefined(overrides) }

    // Review P2: per-query overrides bypass the constructor check — validate
    // the MERGED view (overrides win the spread, so this re-checks the winner).
    this.validateAutoCompactionRetention(opts)

    // Create abort controller for this query
    const currentAbortCtrl = opts.abortController || new AbortController()
    this.abortCtrl = currentAbortCtrl
    const externalAbortSignal = opts.abortSignal
    let onExternalAbort: (() => void) | undefined
    if (externalAbortSignal) {
      if (externalAbortSignal.aborted) {
        currentAbortCtrl.abort(externalAbortSignal.reason)
      } else {
        onExternalAbort = () => currentAbortCtrl.abort(externalAbortSignal.reason)
        externalAbortSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    // Build canUseTool based on permission mode
    const permMode = opts.permissionMode ?? 'bypassPermissions'
    const canUseTool: CanUseToolFn = opts.canUseTool ?? (async (_tool, _input) => {
      if (permMode === 'bypassPermissions' || permMode === 'dontAsk' || permMode === 'auto') {
        return { behavior: 'allow' }
      }
      if (permMode === 'acceptEdits') {
        return { behavior: 'allow' }
      }
      return { behavior: 'allow' }
    })

    // Recreate provider if overrides change credentials, apiType, or (#142) the token-limit field mode
    let provider = this.provider
    if (overrides?.apiType || overrides?.apiKey || overrides?.baseURL || overrides?.legacyMaxTokens !== undefined) {
      const resolvedApiType = overrides.apiType ?? this.apiType
      provider = createProvider(resolvedApiType, {
        apiKey: overrides.apiKey ?? this.apiCredentials.key,
        baseURL: overrides.baseURL ?? this.apiCredentials.baseUrl,
        diagnostics: this.sink, // #78: construction-time sink (logger is construction-only, R4)
        legacyMaxTokens: overrides.legacyMaxTokens ?? this.apiCredentials.legacyMaxTokens, // #142
      })
    }

    // Resolve the root agent's effective capabilities exactly once per query.
    // Root capability rule (issue #72 / PR #73 review): capabilities come from
    // the PER-QUERY effective definition (rootDefinition reads the query
    // override first, falling back to constructor config), and they UNION
    // with the top-level sources — the mcpServers pool and customTools —
    // top-level first, so assembleToolPool's later-wins dedup makes a
    // same-name capability entry override its top-level twin.
    const definition = this.rootDefinition(opts)
    const mergedDefinition: AgentDefinition = {
      ...definition,
      availableSkills: overrides?.availableSkills ?? definition.availableSkills,
    }
    const runtime = this.buildRuntime(opts, provider)
    const caps = definition.capabilities
    const rootCaps: AgentCapabilities = {
      connectionTools: [...this.toolPool, ...(caps?.connectionTools ?? [])],
      customTools: [...(opts.customTools ?? []), ...(caps?.customTools ?? [])],
      skills: caps?.skills,   // #151: fallback now lives in resolveAgent — an
                              // unset capability resolves to the session-registry
                              // + allowlist view there (value-equivalent move)
      allowedTools: overrides?.allowedTools ?? caps?.allowedTools,
      disallowedTools: overrides?.disallowedTools ?? caps?.disallowedTools,
    }
    const resolved = resolveAgent(runtime, rootCaps, mergedDefinition, {
      skillRegistry: this.skillRegistry,
      diagnostics: this.sink,
    })

    // Resolve any prior unknown commits (including host-retried handles) or
    // pending durable history reload before issuing another model request.
    await this.syncSessionStateBeforeWrite()

    // For continueQuery, there is no accepted `user` input checkpoint to act as
    // a pre-dispatch CAS fence. Verify session existence, revision, branch, and
    // ownership BEFORE invoking the engine/provider or executing any tool (#203).
    if (mode.kind === 'continue') {
      await this.assertContinuationWritable()
    }

    // Sync from previous engine — external modifications (e.g. revert)
    // may have changed engine.messages without updating this.history
    if (this.currentEngine) {
      this.history = this.currentEngine.getMessages()
    }

    // Create query engine with current conversation state
    const engineLogger = opts.logger ?? this.cfg.logger // #78 R5: engine-scoped
    const engine = new QueryEngine({
      runtime,
      resolved,
      subAgents: opts.subAgents,
      agentId: opts.agentId ?? 'main',
      maxTurns: mergedDefinition.maxTurns ?? 10,
      maxBudgetUsd: opts.maxBudgetUsd,
      thinking: opts.thinking,
      jsonSchema: opts.jsonSchema,
      canUseTool,
      includePartialMessages: opts.includePartialMessages ?? false,
      abortSignal: this.abortCtrl.signal,
      hookRegistry: this.hookRegistry,
      sessionId: this.sid,
      store: this.v4store ?? undefined,
      coordinator: this.v4coordinator ?? undefined,
      ownership: this.v4Ownership,
      contextWindow: opts.contextWindow,
      maxRequestBodyBytes: opts.maxRequestBodyBytes,
      maxSessionQueries: opts.maxSessionQueries,
      // issue #122: host-configurable retention for the automatic compaction
      // path (engine reads these at its auto-compact call site).
      autoCompactionProtectedQueries: opts.autoCompactionProtectedQueries,
      autoCompactionToolProtectedQueries: opts.autoCompactionToolProtectedQueries,
      effort: opts.effort,
      snapshotEngine: opts.snapshotEngine ?? this.cfg.snapshotEngine,
      // #78 R5: engine-scoped query logger (pre-existing capability):
      // overrides.logger → that query's engine only; else the construction
      // sink; else undefined so the engine builds its own '[engine]'-
      // prefixed logger (byte-preserving).
      logger: engineLogger !== undefined ? adaptToDiagnosticsSink(engineLogger) : undefined,
      logLevel: opts.logLevel ?? this.cfg.logLevel,
    }, { lastInputTokens: this.lastInputTokens, lastOutputTokens: this.lastOutputTokens })
    this.currentEngine = engine

    // Inject existing conversation history
    for (const msg of this.history) {
      (engine as any).messages.push(msg)
    }

    // Run the engine (try/finally ensures persistence even on abort)
    const preSubmitSnapshot = engine.snapshot()
    let skipFinalPersistence = false
    let inFlightError: unknown
    try {
      const eventStream = mode.kind === 'user'
        ? engine.submitMessage(mode.input)
        : engine.continueQuery({ reminder: mode.reminder })
      for await (const event of eventStream) {
        // messageLog is a PROJECTION of engine events (issue #54): entries
        // reuse the engine history message's uuid and timestamp. A prompt
        // blocked by UserPromptSubmit hooks never gets a 'user' event, so
        // it enters neither history nor messageLog. Tool results, recovery
        // prompts, and subagent traffic never arrive as user/assistant
        // events here (executeTools only yields tool_result events).
        if (mode.kind === 'user' && event.type === 'user') {
          // #158: the first 'user' event means UserPromptSubmit hooks passed
          // and the engine is live — self-register before any mid-query child
          // write. Blocked or immediately-aborted queries never reach this
          // point, so they leave no register-only empty row (the old
          // persistCheckpoint invariant). Idempotent via v4Registered.
          let receipt: OperationReceipt | undefined
          try {
            // #195: persist the accepted user message immediately instead of
            // waiting for the final checkpoint after a long query. Track the
            // ENTIRE lifecycle (initial register + loadSession/prepare/commit)
            // in one shared entry from before register starts, and keep the
            // pending prefix local until the checkpoint resolves so close()
            // never sees or re-checkpoints an unconfirmed input.
            const acceptedHistory = engine.getMessages()
            const attempt: { prepared?: PreparedOperation } = {}
            const acceptedInputWrite = (async () => {
              await this.ensureV4Registered()
              return this.persistCheckpoint(attempt, acceptedHistory)
            })()
            const pendingEntry = { promise: acceptedInputWrite, attempt }
            this.pendingAcceptedInput = pendingEntry
            try {
              receipt = await acceptedInputWrite
              this.history = acceptedHistory
            } finally {
              if (this.pendingAcceptedInput === pendingEntry) {
                this.pendingAcceptedInput = undefined
              }
            }
          } catch (error) {
            // #195 review P1: the user event was never exposed to the host.
            // Roll back engine + Agent history to the pre-submit state and skip
            // the final checkpoint so neither finally, close(), nor the next
            // query can implicitly commit this unconfirmed input under a new
            // operationId. A CoordinatorUnknownError still carries its original
            // `prepared` for explicit query/retry recovery by the host.
            skipFinalPersistence = true
            this.trackUnknownOperation(error)
            engine.restore(preSubmitSnapshot)
            this.history = engine.getMessages()
            throw error
          }
          this.messageLog.push({
            type: 'user',
            message: { role: 'user', content: mode.input },
            uuid: event.uuid,
            timestamp: event.timestamp,
          })
          yield {
            ...event,
            persisted: receipt !== undefined,
            ...(receipt?.operationId !== undefined ? { operationId: receipt.operationId } : {}),
            ...(receipt?.revision !== undefined ? { revision: receipt.revision } : {}),
          }
          continue
        } else if (event.type === 'assistant') {
          event.session_id = this.sid
          this.messageLog.push({
            type: 'assistant',
            message: event.message,
            uuid: event.uuid,
            timestamp: event.timestamp,
          })
        } else if (
          event.type === 'system'
          && event.subtype === 'warning'
          && event.imageStripChanges?.length
        ) {
          // #195 review P2: the engine has replaced images with request-size
          // placeholders but has not called the provider yet. Persist those
          // explicit replacements now; if fencing rejects the write, abort the
          // query rather than running a model request against content whose
          // durable form still differs.
          try {
            await this.persistImageStripRevisions(event.imageStripChanges ?? [])
          } catch (error) {
            // The engine may have compacted and stripped before this explicit
            // revision failed. Never leave the unpersisted summary pair or a
            // half-applied in-memory context where close() / the next query can
            // checkpoint it as ordinary messages: restore the latest durable
            // store context (which also includes any revisions that DID land).
            skipFinalPersistence = true
            this.trackUnknownOperation(error)
            let restored = false
            if (this.v4store) {
              try {
                await this.syncSessionStateBeforeWrite(true)
                engine.restore({ ...engine.snapshot(), messages: this.history })
                this.history = engine.getMessages()
                restored = true
              } catch {
                // Fall through to the pre-submit in-memory snapshot below.
              }
            }
            if (!restored) {
              engine.restore(preSubmitSnapshot)
              this.history = engine.getMessages()
              this.historyResyncRequired = true
            }
            throw error
          }
        }

        yield event
      }
    } catch (e) {
      inFlightError = e
      throw e
    } finally {
      if (externalAbortSignal && onExternalAbort) {
        externalAbortSignal.removeEventListener('abort', onExternalAbort)
      }
      this.history = engine.getMessages()
      const engineState = engine.getState()
      this.lastInputTokens = engineState.lastInputTokens
      this.lastOutputTokens = engineState.lastOutputTokens

      if (!skipFinalPersistence) {
        try {
          // 评审 R1/R12：引擎全部自动压缩的原文快照 → 依次提交 §4.2 compact 操作
          // （post = 下一快照 ?? 当前 history——不依长度猜测；兼容缺该方法的旧引擎 mock）
          const captures = typeof engine.consumePreCompactCaptures === 'function'
            ? engine.consumePreCompactCaptures()
            : []
          for (let idx = 0; idx < captures.length; idx++) {
            const postState = captures[idx + 1] ?? this.history
            await this.commitCompactOperation(captures[idx]!, postState)
          }
          await this.persistCheckpoint()
        } catch (saveErr) {
          if (inFlightError) {
            // spec §7 masking guard: the original error always wins; the
            // checkpoint failure is logged, never thrown over it.
            this.sink.error('[session] checkpoint failed (original error preserved)',
              { errorType: stableErrorType(saveErr) }, saveErr)
          } else {
            throw saveErr
          }
        }
      }
    }
  }

  /**
   * Convenience method: send a prompt and collect the final answer as a single object.
   * Internally iterates through the streaming query and aggregates the outcome.
   *
   * Accepts `AgentInput`: a plain string, or rich content blocks
   * (`ContentBlockParam[]`, e.g. text + images) — see issue #60.
   */
  async prompt(
    text: AgentInput,
    overrides?: QueryOverrides,
  ): Promise<QueryResult> {
    const t0 = performance.now()
    const collected = {
      text: '',
      turns: 0,
      tokens: { in: 0, out: 0 },
      usage: undefined as TokenUsage | undefined,
      is_error: false,
      error_type: undefined as string | undefined,
      errors: undefined as string[] | undefined,
    }

    for await (const ev of this.query(text, overrides)) {
      switch (ev.type) {
        case 'assistant': {
          // Extract the last assistant text (multi-turn: only final answer matters)
          const fragments = (ev.message.content as any[])
            .filter((c: any) => c.type === 'text')
            .map((c: any) => c.text)
          if (fragments.length) collected.text = fragments.join('')
          break
        }
        case 'result': {
          collected.turns = ev.num_turns ?? 0
          collected.tokens.in = ev.usage?.input_tokens ?? 0
          collected.tokens.out = ev.usage?.output_tokens ?? 0
          // #149: pass the result event's normalized five-field usage through
          // (spread decouples the reference; the guard keeps the ?? fallback
          // below live — {...undefined} would be a truthy empty object).
          collected.usage = ev.usage ? { ...ev.usage } : undefined
          // Issue #28: never present an engine error result as a successful
          // QueryResult. The engine signals failure via is_error:true (hook
          // block) and/or an 'error*' subtype (stream error, max turns/budget).
          const subtype = typeof ev.subtype === 'string' ? ev.subtype : ''
          if (ev.is_error === true || subtype.startsWith('error')) {
            collected.is_error = true
            // Prefer the structured classification (e.g. 'rate_limit'); fall
            // back to the subtype (e.g. 'error_during_execution').
            collected.error_type = ev.error_type ?? subtype
            collected.errors = ev.errors
          }
          break
        }
      }
    }

    return {
      text: collected.text,
      usage: collected.usage ?? { input_tokens: collected.tokens.in, output_tokens: collected.tokens.out },
      num_turns: collected.turns,
      duration_ms: Math.round(performance.now() - t0),
      messages: [...this.messageLog],
      // Only attach error fields when an error occurred — keeps the success
      // shape identical to before this fix.
      ...(collected.is_error
        ? {
            is_error: true,
            error_type: collected.error_type,
            errors: collected.errors ?? [],
          }
        : {}),
    }
  }

  /**
   * Append-only audit log of every user prompt + assistant response emitted to
   * this agent, in chronological order. Never affected by compaction.
   *
   * Contrast with {@link getMessageHistory}, which returns what the engine
   * actually sees on the next query (post-compaction when triggered).
   */
  getMessageLog(): Message[] {
    return [...this.messageLog]
  }

  /**
   * Reset conversation history.
   */
  clear(): void {
    this.history = []
    this.messageLog = []
  }

  /**
   * Interrupt the current query.
   */
  async interrupt(): Promise<void> {
    this.abortCtrl?.abort()
  }

  // --------------------------------------------------------------------------
  // History (for revert/fork targeting)
  // --------------------------------------------------------------------------

  /**
   * Engine's persistent conversation history — what the LLM actually sees on
   * the next query. Post-compaction (when maxSessionQueries triggers halved
   * compaction), this is `[summary_pair, ...recent_queries]`.
   *
   * Use this for revert/fork targeting, session persistence, or any logic
   * that needs to mirror the engine's view of the conversation.
   *
   * Contrast with {@link getMessageLog}, which returns the append-only audit
   * log of every emitted user/assistant message (never compacted).
   */
  async getMessageHistory(): Promise<NormalizedMessageParam[]> {
    await this.setupDone
    // Deep copy: callers may reorder or mutate blocks; that must never mutate
    // the live engine transcript in place (#195 review P1).
    return structuredClone(this.history)
  }

  /**
   * v4 §4.2（评审 R1/R11/R12）：压缩原子提交——pending 原文 + summary 以**一个 compact
   * 操作**落库（planCompact 构造；coordinator 提交）。pre/post 由压缩发生点显式提供
   * （不依长度猜测）。covers 展开自旧 context（§2.2 单层——多轮压缩不把旧摘要装入新
   * covers）；双头 summary 均为 summary 记录（synthetic summary-user 不进有效用户历史）。
   */
  private async commitCompactOperation(
    pre: readonly NormalizedMessageParam[],
    post: readonly NormalizedMessageParam[],
  ): Promise<void> {
    if (this.cfg.persistSession === false) return
    if (!this.v4store || !this.v4coordinator) return
    if (post.length < 2) return   // 真实产物下限 = summary pair（R20：空 kept 合法）
    // 与 persistCheckpoint 相同的登记/索引前提
    await this.ensureV4Registered()
    const state = await this.v4store.loadSession(this.sid)
    if (!state) return
    if (!this.v4Index) {
      this.v4Index = await CommittedMessageIndex.rebuild(this.v4store, this.sid, state.currentBranchId || 'b1')
    }
    if (state.revision !== this.v4Revision) {
      if (this.engineCompactRevision === state.revision) {
        this.v4Revision = state.revision
        this.v4Index = await CommittedMessageIndex.rebuild(this.v4store, this.sid, state.currentBranchId || 'b1')
      } else {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
    }
    // R19/R20/R21：提交核心与子代理共用（store/compact-commit.ts——head[0] 为
    // 摘要记录、空 kept 合法；post.length < 2 才跳过）
    const result = await planAndCommitCompact(
      { store: this.v4store, coordinator: this.v4coordinator },
      this.sid, pre, post,
      { expectedRevision: this.v4Revision },
    )
    if (result === undefined) return
    this.v4Index?.apply(result.newRecords)
    this.v4Revision = result.receipt.revision ?? this.v4Revision
    this.engineCompactRevision = this.v4Revision   // own-compact 识别回执
    this.sessionRevision = this.v4Revision
  }

  private trackUnknownOperation(error: unknown): void {
    if (!(error instanceof CoordinatorUnknownError)) return
    const prepared = error.prepared
    if (this.pendingUnknownWrites.some((item) => item.operationId === prepared.operationId)) return
    // Keep only lightweight metadata, never the full input payload.
    this.pendingUnknownWrites.push({
      operationId: prepared.operationId,
      kind: prepared.kind,
      ...('expectedRevision' in prepared ? { expectedRevision: prepared.expectedRevision } : {}),
    })
  }

  private removeUnknownWriteRef(operationId: string): void {
    const index = this.pendingUnknownWrites.findIndex((item) => item.operationId === operationId)
    if (index >= 0) this.pendingUnknownWrites.splice(index, 1)
  }

  /**
   * Shared pre-operation guard for query(), compactStream() and close():
   * - Recheck tracked unknown operationIds. Once a receipt exists, reload only
   *   if store revision matches that receipt, removing the ref after reload.
   * - Receipt === null handles remain retryable by the host at the SAME premise
   *   revision, and are pruned only once LOCAL v4Revision exceeds expectedRevision
   *   (so a commit landing between query() and loadSession() is never mistaken for
   *   premise expiry). Any remaining version jump re-checks our original receipts
   *   before falling back to SessionConflictError for unrelated external writes.
   * - An uncommitted first register with no session row is a legal unregistered
   *   initial state: drop that handle and let the next explicit input register.
   */
  private async syncSessionStateBeforeWrite(forceDurableReload = false): Promise<void> {
    if (this.pendingUnknownWrites.length === 0 && !this.historyResyncRequired && !forceDurableReload) return
    if (!this.v4store || !this.v4coordinator) {
      if (this.historyResyncRequired) throw new Error('Cannot resync session history without a store')
      return
    }
    const store = this.v4store
    const coordinator = this.v4coordinator
    let reloaded = false

    for (const ref of [...this.pendingUnknownWrites]) {
      const receipt = await coordinator.query(this.sid, ref.operationId)
      if (receipt !== null) {
        if (await this.applyConfirmedReceipt(receipt)) reloaded = true
        this.removeUnknownWriteRef(ref.operationId)
        continue
      }

      const handleState = await store.loadSession(this.sid)
      if (!handleState) {
        if (ref.kind === 'register' && !this.v4Registered && this.v4Revision === 0) {
          this.removeUnknownWriteRef(ref.operationId)
          continue
        }
        throw new SessionNotFoundError(this.sid)
      }
      if (typeof ref.expectedRevision === 'number' && this.v4Revision > ref.expectedRevision) {
        this.removeUnknownWriteRef(ref.operationId)
      }
    }

    let state = await store.loadSession(this.sid)
    if (!state) {
      // Initial register was confirmed not committed and session was never created.
      if (!this.v4Registered && this.v4Revision === 0 && this.pendingUnknownWrites.length === 0) return
      throw new SessionNotFoundError(this.sid)
    }
    if (state.revision !== this.v4Revision) {
      // A tracked operation may have committed between query() and loadSession().
      // Recheck by its original operationId and adopt ONLY confirmed own receipts.
      for (const ref of [...this.pendingUnknownWrites]) {
        const receipt = await coordinator.query(this.sid, ref.operationId)
        if (receipt === null) continue
        const reloadedContext = await this.applyConfirmedReceipt(receipt)
        this.removeUnknownWriteRef(ref.operationId)
        if (reloadedContext) {
          reloaded = true
          const refreshed = await store.loadSession(this.sid)
          if (!refreshed) throw new SessionNotFoundError(this.sid)
          state = refreshed
          if (state.revision === this.v4Revision) break
        }
      }
    }
    if (state.revision !== this.v4Revision) {
      throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
    }
    // Revision equality is verified above. At revision 0, a materialized branch
    // can still be new to us (e.g. importLegacySession defaults to revision 0 into
    // a register-only row); reload it safely rather than running on empty history.
    const hasUnsyncedRev0Branch = state.revision === 0 && state.branches.length > 0
    if (!reloaded && (forceDurableReload || this.historyResyncRequired || hasUnsyncedRev0Branch)) {
      await this.loadVerifiedDurableContext(state.revision)
    }
  }

  private async assertContinuationWritable(): Promise<void> {
    if (!this.v4store) return
    const assertStateMatches = async (): Promise<void> => {
      const state = await this.v4store!.loadSession(this.sid)
      if (!state) {
        if (!this.v4Registered && this.v4Revision === 0) return
        throw new SessionNotFoundError(this.sid)
      }
      if (state.revision !== this.v4Revision) {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
      if (
        state.currentBranchId &&
        !state.branches.some((b) => b.branchId === state.currentBranchId)
      ) {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
      if (state.revision === 0 && state.branches.length > 0 && this.history.length === 0) {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
      if (
        this.v4Ownership.rootSessionId &&
        state.ownership.rootSessionId &&
        state.ownership.rootSessionId !== this.v4Ownership.rootSessionId
      ) {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
    }

    await assertStateMatches()
    if (this.v4coordinator && this.cfg.persistSession !== false) {
      await this.v4coordinator.execute(this.sid, {
        kind: 'register',
        ownership: this.v4Ownership,
      })
      this.v4Registered = true
      await assertStateMatches()
    }
  }

  /**
   * Apply a confirmed operation receipt to local state. Only receipts carrying a
   * transcript revision may load/claim context version; a versionless register
   * receipt merely confirms registration and removes the pending ref so that a
   * subsequent own checkpoint receipt (or the final store-revision equality
   * check) decides the transcript state.
   */
  private async applyConfirmedReceipt(receipt: OperationReceipt): Promise<boolean> {
    if (receipt.revision !== undefined) {
      await this.loadVerifiedDurableContext(receipt.revision)
      return true
    }
    if (receipt.kind === 'register') {
      this.v4Registered = true
      // Keep resync pending until a verified durable context+index reload
      // succeeds; otherwise a transient read failure would make retries skip
      // rev0 imported history.
      this.historyResyncRequired = true
    }
    return false
  }

  private async loadVerifiedDurableContext(expectedRevision: number): Promise<void> {
    const store = this.v4store
    if (!store) throw new Error('Cannot resync session history without a store')
    const state = await store.loadSession(this.sid)
    if (!state) throw new SessionNotFoundError(this.sid)
    if (state.revision !== expectedRevision) {
      throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
    }
    // Complete all reads before mutating in-memory cursor/index state.
    const durableHistory = state.branches.length > 0
      ? await store.loadContext(this.sid, state.currentBranchId)
      : []
    const rebuiltIndex = await CommittedMessageIndex.rebuild(
      store, this.sid, state.currentBranchId || 'b1',
    )
    this.history = durableHistory
    this.v4Index = rebuiltIndex
    this.v4Revision = state.revision
    this.sessionRevision = state.revision
    this.historyResyncRequired = false
    // Invalidate atomically with installing history: even if a later sync read
    // fails, the next query must build from restored history, never the old engine.
    this.currentEngine = null
  }

  /**
   * Self-register the session row before the first write (spec §2.3) —
   * idempotent via v4Registered. query() calls this on the first 'user' event
   * so mid-query subagent spawns (Task/MultiTask) see the root registered
   * (issue #158); the resume path pre-sets v4Registered (row already exists)
   * and the short-circuit keeps that path unchanged.
   */
  private async ensureV4Registered(): Promise<void> {
    if (this.v4Registered) return
    if (this.cfg.persistSession === false) return
    if (!this.v4store || !this.v4coordinator) return
    await this.v4coordinator.execute(this.sid, {
      kind: 'register',
      ownership: this.v4Ownership,
    })
    this.v4Registered = true
  }

  /**
   * Explicitly revise ONLY the message IDs that the engine marked as modified
   * by request-size image stripping (issue #195 review P2). Never run a broad
   * content diff here: engine context pruning (`pruneMessages`) and caller
   * mutations are not user edits to committed history. Each revision keeps the
   * original id/timestamp/_snapshot and replaces the effective context entry
   * in place via buildReviseContext.
   */
  private async persistImageStripRevisions(
    changes: readonly SDKImageStripChange[],
  ): Promise<void> {
    if (this.cfg.persistSession === false) return
    if (!this.v4store || !this.v4coordinator || !this.v4Index || changes.length === 0) return
    const requestedIds = new Set(changes.map((change) => change.messageId))

    const initialState = await this.v4store.loadSession(this.sid)
    if (!initialState || !initialState.currentBranchId) return
    const initialBranch = initialState.branches.find((b) => b.branchId === initialState.currentBranchId)
    if (!initialBranch || initialBranch.effective.length === 0) return
    const effectiveRecords = await this.v4store.loadRecords(this.sid, initialBranch.effective)
    const committedTargetIds: string[] = []
    for (const record of effectiveRecords) {
      if (record !== null && requestedIds.has(record.messageId)) {
        committedTargetIds.push(record.messageId)
      }
    }

    for (const messageId of committedTargetIds) {
      // Reload after each own revision so the next contextUpdate is computed
      // from the latest branch context / effective record ids.
      const state = await this.v4store.loadSession(this.sid)
      if (!state || !state.currentBranchId) return
      if (state.revision !== this.v4Revision) {
        throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
      }
      const branch = state.branches.find((b) => b.branchId === state.currentBranchId)
      if (!branch) continue
      const records = await this.v4store.loadRecords(this.sid, branch.records)
      const recordMap = new Map<string, MessageRecord>()
      for (const record of records) {
        if (record !== null) recordMap.set(record.recordId, record)
      }
      const currentRecordId = branch.effective.find(
        (rid) => recordMap.get(rid)?.messageId === messageId,
      )
      if (currentRecordId === undefined) continue
      const currentEffectiveRecord = recordMap.get(currentRecordId)
      if (!currentEffectiveRecord) continue

      // Build from the COMMITTED message and apply only the engine-reported
      // image replacements — never write mutable in-memory text or metadata.
      const revisedMessage = structuredClone(currentEffectiveRecord.message)
      let content = revisedMessage.content
      if (Array.isArray(content)) {
        for (const change of changes) {
          if (change.messageId !== messageId) continue
          const targetBlock: NormalizedContentBlock | undefined = content[change.blockIndex]
          if (change.subIndex !== undefined) {
            if (
              targetBlock !== undefined
              && typeof targetBlock !== 'string'
              && targetBlock.type === 'tool_result'
              && Array.isArray(targetBlock.content)
            ) {
              const subBlock = targetBlock.content[change.subIndex] as { type?: unknown } | undefined
              if (subBlock?.type !== 'image') continue
              const nextContent: NormalizedContentBlock[] = [...content]
              const nextSubContent = [...targetBlock.content]
              nextSubContent[change.subIndex] = change.replacement
              nextContent[change.blockIndex] = { ...targetBlock, content: nextSubContent }
              content = nextContent
            }
          } else if (targetBlock?.type === 'image') {
            // Verify the COMMITTED slot still holds an image — never overwrite
            // user text at a position shifted by caller block reordering.
            const nextContent: NormalizedContentBlock[] = [...content]
            nextContent[change.blockIndex] = change.replacement
            content = nextContent
          }
        }
        revisedMessage.content = content
      }

      // Idempotence guard: an already-applied revision is a no-op.
      if (canonicalJSON(currentEffectiveRecord.message.content) === canonicalJSON(revisedMessage.content)) {
        continue
      }
      const newRecord: NewRecord = {
        recordId: crypto.randomUUID(),
        message: revisedMessage,
        actor: { kind: 'main' },
      }
      const contextUpdate = buildReviseContext(
        branch, currentRecordId, newRecord.recordId, messageId, recordMap,
      )
      const receipt = await this.v4coordinator.execute(this.sid, {
        kind: 'revise',
        expectedRevision: this.v4Revision,
        changeSet: {
          kind: 'revise',
          branchId: branch.branchId,
          messageId,
          newRecord,
          contextUpdate,
        },
      })
      this.v4Index.apply([newRecord])
      this.v4Revision = receipt.revision ?? this.v4Revision
      this.sessionRevision = this.v4Revision
    }
  }

  /**
   * Persist the current history as a session checkpoint (v4, issue #131 P3):
   * WriteCoordinator + CommittedMessageIndex incremental diff. Without a
   * store the agent is ephemeral (no persistence). Conflicts propagate;
   * query() masks behind any in-flight error.
   */
  private async persistCheckpoint(
    attempt?: { prepared?: PreparedOperation },
    historyOverride?: readonly NormalizedMessageParam[],
  ): Promise<OperationReceipt | undefined> {
    const history = historyOverride ?? this.history
    if (this.cfg.persistSession === false || history.length === 0) return

    // ── v4 path (issue #131 P3): WriteCoordinator + CommittedMessageIndex ──
    if (this.v4store && this.v4coordinator) {
      // Self-register before first write (spec §2.3) — normally a no-op:
      // the first 'user' event already registered (#158).
      await this.ensureV4Registered()
      // Build index on first use or after compact
      if (!this.v4Index) {
        const state = await this.v4store.loadSession(this.sid)
        this.v4Index = await CommittedMessageIndex.rebuild(this.v4store, this.sid, state?.currentBranchId || 'b1')
      }
      // syncBeforeCheckpoint: detect external modifications → throw on conflict
      const state = await this.v4store.loadSession(this.sid)
      if (state && state.revision !== this.v4Revision) {
        const isOwnCompact = this.engineCompactRevision === state.revision
        if (isOwnCompact) {
          this.v4Revision = state.revision
          this.v4Index = await CommittedMessageIndex.rebuild(this.v4store, this.sid, state.currentBranchId)
        } else {
          // External modification: throw — do NOT auto-reload (would silently drop pending content)
          throw new SessionConflictError(this.sid, this.v4Revision, state.revision)
        }
      }
      // Incremental diff → only new records (committed message content is
      // never implicitly revised here; image strips are handled explicitly).
      const newRecords = this.v4Index.diff(history, (message) => ({
        recordId: crypto.randomUUID(),
        message,
        actor: { kind: 'main' },
      }))
      if (newRecords.length === 0) return  // no change — skip
      const branchId = state?.currentBranchId || 'b1'
      // R16：Agent 侧 prepare——operationId 先于 dispatch 可知；close 超时可暴露
      // prepared 供宿主 query/retry 恢复同一操作。经 coordinator.retry 派发
      //（与 execute 相同的 dispatch 路径；auth 于 dispatch 注入、指纹不含 auth）。
      const prepared = prepareOperation(this.sid, {
        kind: 'checkpoint',
        // §8.3：create-only 由 store 侧按转录存在性判定（checkCas hasTranscript）；
        // 恒发数值 premise——register 建行 revision=0 匹配，导入 initialRevision=0
        // 亦匹配（评审 #8：不得用数值 0 推断 create-only）
        expectedRevision: this.v4Revision,
        changeSet: {
          kind: 'checkpoint', branchId, newRecords,
          // issue #115: activations ride every checkpoint (resume restores them)
          metadataPatch: { activatedTools: this.activatedToolsSnapshot() },
        },
      })
      this.inFlightCheckpointPrepared = prepared
      if (attempt !== undefined) attempt.prepared = prepared   // R26：句柄绑定本次尝试
      const receipt = await this.v4coordinator.retry(this.sid, prepared).finally(() => {
        this.inFlightCheckpointPrepared = undefined
      })
      this.v4Index.apply(newRecords)
      this.v4Revision = receipt.revision ?? this.v4Revision
      this.sessionRevision = this.v4Revision
      return receipt
    }
    // v3 retired (issue #131 P3): no store → ephemeral agent (no persistence)
  }

  /**
   * Fire lifecycle hooks. Returns hook outputs; never throws.
   */
  private async executeHooks(
    event: HookEvent,
    extra?: Partial<HookInput>,
  ): Promise<HookOutput[]> {
    if (!this.hookRegistry.hasHooks(event)) return []
    try {
      return await this.hookRegistry.execute(event, {
        event,
        sessionId: this.sid,
        cwd: this.cfg.cwd || process.cwd(),
        ...extra,
      })
    } catch {
      return []
    }
  }

  /**
   * Manually trigger compaction of the current conversation history.
   *
   * Summarizes older history while protecting the most recent queries, firing
   * PreCompact/PostCompact hooks. Streams `compact` events (start/progress/end)
   * so callers can surface progress (e.g. a `/compact` command). Uses the same
   * algorithm as auto-compaction. Persists the session afterwards.
   */
  async *compactStream(opts?: { protectedQueries?: number; toolProtectedQueries?: number }): AsyncGenerator<SDKCompactMessage> {
    await this.setupDone
    await this.syncSessionStateBeforeWrite()
    await this.executeHooks('PreCompact')
    let pre: NormalizedMessageParam[] | undefined
    let compacted = false
    try {
      const state: AutoCompactState = {
        compacted: false,
        turnCounter: 0,
        consecutiveFailures: 0,
        lastInputTokens: this.lastInputTokens,
        lastOutputTokens: this.lastOutputTokens,
      }
      // Direct `yield*` delegation: same event-forwarding and cancellation
      // semantics as compactSessionStream() (cancellation reaches the
      // provider generator's finally).
      pre = this.history
      const result = yield* compactMessagesStream({
        provider: this.provider,
        model: this.modelId,
        messages: this.history,
        state,
        protectedQueries: opts?.protectedQueries,
        toolProtectedQueries: opts?.toolProtectedQueries,
      })
      this.history = result.messages
      this.lastInputTokens = result.state.lastInputTokens
      this.lastOutputTokens = result.state.lastOutputTokens
      compacted = result.compacted
      await this.executeHooks('PostCompact')
    } catch {
      // Leave history unchanged on failure; skip PostCompact
    }

    // 评审 R1/R12 + #188：§4.2 压缩原子提交以明确成功结果为判据；等长摘要
    // 替换同样必须提交，失败/无操作不产生伪 summary 历史。
    if (pre !== undefined && compacted) {
      await this.commitCompactOperation(pre, this.history)
    }
    await this.persistCheckpoint()
  }

  /**
   * Manually trigger compaction (non-streaming convenience wrapper).
   *
   * Consumes `compactStream()` and returns the resulting summary. Useful when a
   * caller does not need incremental progress events.
   */
  async compact(opts?: { protectedQueries?: number; toolProtectedQueries?: number }): Promise<{ summary: string; compacted: boolean }> {
    let summary = ''
    for await (const ev of this.compactStream(opts)) {
      if (ev.type === 'compact' && ev.phase === 'end') {
        summary = ev.summary ?? ''
      }
    }
    return { summary, compacted: summary.length > 0 }
  }

  /**
   * Change the model during a session.
   */
  async setModel(model?: string): Promise<void> {
    if (model) {
      this.modelId = model
      this.cfg.model = model
    }
  }

  /**
   * Change the permission mode during a session.
   */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.cfg.permissionMode = mode
  }

  /**
   * Set maximum thinking tokens.
   */
  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    if (maxThinkingTokens === null) {
      this.cfg.thinking = { type: 'disabled' }
    } else {
      this.cfg.thinking = { type: 'enabled', budgetTokens: maxThinkingTokens }
    }
  }

  /**
   * Get the session ID.
   */
  getSessionId(): string {
    return this.sid
  }

  /**
   * Get the current API type.
   */
  getApiType(): ApiType {
    return this.apiType
  }

  /**
   * Reload all skills from filesystem and bundled definitions.
   * Returns the updated skills list and any changes.
   *
   * When `autoDiscoverSkills` is false this is a complete no-op: it does not
   * clear, scan, mutate, or emit onSkillsUpdated, preserving skills the host
   * loaded explicitly via loadSkillsFromFilesystem().
   *
   * NOTE: Not safe against concurrent access — the filesystem overlay is
   * cleared before re-registering. Do not call while the agent is actively
   * processing, as concurrent reads may see an empty registry.
   */
  async reloadSkills(): Promise<{ skills: string[]; added?: string[]; removed?: string[] }> {
    if (this.cfg.autoDiscoverSkills === false) {
      return { skills: this.skillRegistry.getUserInvocable().map(s => s.name).sort() }
    }

    const before = this.skillRegistry.getUserInvocable().map(s => s.name).sort()

    // Clear filesystem-loaded skills (programmatic skills in defaultRegistry are untouched)
    this.skillRegistry.clearFilesystem()

    // Reload filesystem skills if settingSources is configured
    if (this.cfg.settingSources && this.cfg.settingSources.length > 0) {
      try {
        const cwd = this.cfg.cwd ?? process.cwd()
        await loadSkillsFromFilesystem(cwd, this.cfg.settingSources, {
          extraUserSkillDirs: this.cfg.extraUserSkillDirs,
        }, this.skillRegistry)
      } catch (error) {
        this.sink.error('Failed to reload filesystem skills', { errorType: stableErrorType(error) }, error)
      }
    }

    const after = this.skillRegistry.getUserInvocable().map(s => s.name).sort()
    const beforeSet = new Set(before)
    const afterSet = new Set(after)
    const added = after.filter(s => !beforeSet.has(s))
    const removed = before.filter(s => !afterSet.has(s))

    const result = {
      skills: after,
      ...(added.length > 0 ? { added } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    }

    if (this.cfg.onSkillsUpdated) {
      this.cfg.onSkillsUpdated({
        type: 'system',
        subtype: 'skills_updated',
        ...result,
      })
    }

    return result
  }

  /**
   * Register a single skill programmatically.
   */
  registerSkill(definition: SkillDefinition): void {
    // Deliberately writes to the GLOBAL defaultRegistry — programmatic
    // skills are globally shared by design (visible to all agents).
    registryRegisterSkill(definition)
  }

  /**
   * Unregister a single skill by name.
   * Returns true if the skill was found and removed.
   */
  unregisterSkill(name: string): boolean {
    // Delegates to the GLOBAL defaultRegistry (see registerSkill above).
    return registryUnregisterSkill(name)
  }

  /**
   * Get the list of available skills (whitelist).
   */
  getAvailableSkills(): string[] | undefined {
    return this.cfg.agent?.availableSkills
  }

  /**
   * Set the available skills whitelist.
   */
  setAvailableSkills(availableSkills: string[] | undefined): void {
    if (this.cfg.agent) {
      this.cfg.agent.availableSkills = availableSkills
    } else if (availableSkills !== undefined) {
      this.cfg.agent = { description: 'Main agent', prompt: '', availableSkills }
    }
  }

  /**
   * Close MCP connections and clean up.
   * Optionally persist session to disk.
   */
  async close(): Promise<void> {
    // Cleanup FIRST (issue #4): a hanging checkpoint must never block MCP
    // teardown. The bounded best-effort checkpoint runs last.
    for (const conn of this.mcpLinks) {
      await conn.close()
    }
    this.mcpLinks = []

    // Run gc once on close to clean up unreachable snapshot objects.
    // This is best-effort and non-blocking for shutdown.
    try {
      await this.cfg.snapshotEngine?.gc()
    } catch {
      // ignore
    }

    const timeoutMs = this.cfg.sessionCloseTimeoutMs ?? 5000
    if (timeoutMs === 0 || this.cfg.persistSession === false) return

    const pendingInput = this.pendingAcceptedInput
    if (
      !pendingInput
      && this.history.length === 0
      && this.pendingUnknownWrites.length === 0
      && !this.historyResyncRequired
    ) return

    let timerHandle: ReturnType<typeof setTimeout> | undefined
    const attempt: { prepared?: PreparedOperation } = {}
    // Track the shared input attempt from register through checkpoint, reading
    // its latest prepared at timeout/completion time (it may be prepared after
    // close started while loadSession/register was still pending).
    const checkpoint: Promise<OperationReceipt | undefined> = pendingInput
      ? pendingInput.promise
      : (async () => {
          await this.syncSessionStateBeforeWrite()
          return this.persistCheckpoint(attempt)
        })()
    const completion: Promise<CheckpointCompletion> = checkpoint.then(
      (receipt) => ({
        status: 'committed' as const,
        receipt,
        prepared: pendingInput ? pendingInput.attempt.prepared : attempt.prepared,
      }),
      (error: unknown) => ({
        status: 'failed' as const,
        error,
        prepared: pendingInput ? pendingInput.attempt.prepared : attempt.prepared,
      }),
    )
    const timer = new Promise<never>((_, reject) => {
      timerHandle = setTimeout(
        () => reject(new SessionCloseTimeoutError(
          this.sid,
          timeoutMs,
          pendingInput ? pendingInput.attempt.prepared : this.inFlightCheckpointPrepared,
          completion,
        )),
        timeoutMs,
      )
    })
    try {
      await Promise.race([checkpoint, timer])
    } finally {
      clearTimeout(timerHandle)
      checkpoint.catch(() => {})
    }
  }
}

// --------------------------------------------------------------------------
// Factory function
// --------------------------------------------------------------------------

/** Factory: shorthand for `new Agent(options)`. */
export function createAgent(options: AgentOptions = {}): Agent {
  return new Agent(options)
}

// --------------------------------------------------------------------------
// Standalone query — one-shot convenience wrapper
// --------------------------------------------------------------------------

/**
 * Execute a single agentic query without managing an Agent instance.
 * The agent is created, used, and cleaned up automatically.
 */
export async function* query(params: {
  prompt: AgentInput
  options?: AgentOptions
}): AsyncGenerator<SDKMessage, void> {
  const ephemeral = createAgent(params.options)
  try {
    yield* ephemeral.query(params.prompt)
  } finally {
    await ephemeral.close()
  }
}
