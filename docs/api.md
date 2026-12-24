# API Reference

Top-level functions, Agent methods, configuration options, and environment variables.

## Provider Configuration

### OpenAI-compatible models

Works with OpenAI, DeepSeek, Qwen, Mistral, or any OpenAI-compatible endpoint:

```bash
export ZERONE_AGENT_API_TYPE=openai-completions
export ZERONE_AGENT_API_KEY=sk-...
export ZERONE_AGENT_BASE_URL=https://api.openai.com/v1
export ZERONE_AGENT_MODEL=gpt-4o
```

#### maxTokens serialization (issue #142)

The OpenAI Chat Completions adapter sends the configured `maxTokens` as
`max_completion_tokens` by default — OpenAI deprecated `max_tokens`, and
o-series models reject it. Exactly one limit field is sent, never both, and
the value is never silently dropped or clamped. The setting applies
consistently to streaming, non-streaming, and the image-fallback request
reconstruction.

**Semantic note**: `max_completion_tokens` bounds visible output **plus**
reasoning tokens on reasoning models, so the same numeric value can yield
shorter visible output than legacy `max_tokens` did. Legacy third-party
endpoints' `max_tokens` behavior is not necessarily identical — the rename
does not imply universal semantic equivalence.

**Legacy endpoints (migration)**: for OpenAI-compatible gateways that only
accept the old field, opt in explicitly — at any level:

```ts
// Agent main path (also per-query override: agent.query(prompt, { legacyMaxTokens: true }))
new Agent({ apiType: 'openai-completions', legacyMaxTokens: true, ... })
// or via env: ZERONE_AGENT_LEGACY_MAX_TOKENS=true

// Direct provider construction / factory
new OpenAIProvider({ apiKey, baseURL, legacyMaxTokens: true })
createProvider('openai-completions', { apiKey, baseURL, legacyMaxTokens: true })
```

With `legacyMaxTokens: true`, requests carry only `max_tokens` with the
unchanged configured value. There is no model-name-based detection and no
automatic field-switch retry on HTTP 400 — an endpoint that rejects the
configured field fails loudly; choose the mode that matches your gateway.
Anthropic's separate `max_tokens` parameter is unaffected.

### Third-party Anthropic-compatible providers

```bash
export ZERONE_AGENT_BASE_URL=https://openrouter.ai/api
export ZERONE_AGENT_API_KEY=sk-or-...
export ZERONE_AGENT_MODEL=anthropic/claude-sonnet-4
```

## Reference

### Top-level functions

| Function                              | Description                                                    |
| ------------------------------------- | -------------------------------------------------------------- |
| `query({ prompt, options })`          | One-shot streaming query, returns `AsyncGenerator<SDKMessage>` |
| `createAgent(options)`                | Create a reusable agent with session persistence               |
| `tool(name, desc, schema, handler)`   | Create a tool with Zod schema validation                       |
| `createSdkMcpServer({ name, tools })` | Bundle tools into an in-process MCP server                     |
| `defineTool(config)`                  | Low-level tool definition helper                               |
| `getAllBaseTools()`                   | Get all 18 built-in tools                                      |
| `registerSkill(definition)`           | Register a custom skill                                        |
| `getAllSkills()`                       | Get all registered skills                                      |
| `createProvider(apiType, opts)`        | Create an LLM provider directly                                |
| `createHookRegistry(config)`          | Create a hook registry for lifecycle events                    |
| `listSessions()`                      | List persisted sessions                                        |
| `forkSession(id)`                     | Fork a session for branching                                   |
| `compactMessagesStream(opts)`         | Compact in-memory messages with protected-tail semantics; streams `compact` events and returns messages + state for coherent custom persistence |
| `compactMessages(opts)`               | Non-streaming wrapper for `compactMessagesStream`               |
| `compactSessionStream(opts)`          | Compact a persisted session by `sessionId` (no Agent needed); streams `compact` events, persists messages + summary + token counters atomically. **Host owns cross-request session locking.** |
| `compactSession(opts)`                | Non-streaming wrapper for `compactSessionStream`                |

#### Compaction storage ownership

Use `compactSessionStream()` or `compactSession()` when the SDK owns the
persisted session. Use `compactMessagesStream()` or `compactMessages()` when a
host owns custom storage, then persist the returned `messages` and `state`
together. Both interfaces preserve recent queries verbatim by default.

**Compaction failure visibility (#109)** — on provider failure every surface
keeps the graceful-degradation contract (no throw) but now carries the reason:
the terminal `compact` `end` event and `CompactMessagesResult` /
`CompactSessionResult` include a sanitized `error` string (`err.message`, or
`String(err)` for non-Error throws — trimmed, capped at 500 chars). `error` is
undefined on success, nothing-to-compact, and cancellation, which makes it the
signal that distinguishes a failed compaction from an identity return. An
empty sanitized message falls back to the fixed constant
`'compaction provider call failed'`, so a failed compaction always carries a
non-empty error.

**Compaction options** — two independent knobs control how much of the recent
tail survives. `toolProtectedQueries` is new across all four surfaces;
`QueryEngine.compactStream`/`compact` and `Agent.compactStream`/`compact` gain
both parameters; the engine stream previously accepted positional
`protectedQueries` only.

| Option                 | Default | Meaning                                                                 |
| ---------------------- | ------- | ----------------------------------------------------------------------- |
| `protectedQueries`     | `4`     | Most recent user queries kept verbatim (head summarized, tail kept).    |
| `toolProtectedQueries` | `2`     | Queries inside that tail that keep **full** `tool_result` payloads; older tail results are cleared. |

| Entry point                                                            | Shape                                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `compactMessagesStream(opts)` / `compactMessages(opts)`                 | `opts.protectedQueries`, `opts.toolProtectedQueries`         |
| `compactSessionStream(opts)` / `compactSession(opts)`                   | `opts.protectedQueries`, `opts.toolProtectedQueries`         |
| `QueryEngine.compactStream(protectedQueries?, toolProtectedQueries?)`  | positional args (previously positional `protectedQueries` only) |
| `QueryEngine.compact(protectedQueries?, toolProtectedQueries?)`        | positional args (previously **no arguments**)                |
| `Agent.compactStream(opts?)` / `Agent.compact(opts?)`                  | `{ protectedQueries?, toolProtectedQueries? }` (previously **no arguments**) |

Set `toolProtectedQueries` ≥ tail size to disable tool-result pruning
entirely. Omitting the parameters preserves the historical default values
(4 verbatim queries, of which the last 2 keep full tool results); resulting
behavior changes are listed below.

#### Compaction behavior changes

1. `pruneMessages` now actually protects the last `PRUNE_PROTECTED_QUERIES`
   (4) queries' large tool results — previously it cleared all oversized
   results regardless of recency.
2. Compaction now prunes large tool results beyond the last 2 queries of the
   surviving tail; set `toolProtectedQueries` ≥ tail size to disable. A
   pending final user query occupies one protected slot (completed-tool
   retention 2 → 1 in that state).

The raw all-input helpers `compactConversationStream()`,
`compactConversation()`, and `compactConversationWithProtectedTail()` are no
longer exported from the package root. Migrate custom-storage integrations to
`compactMessagesStream()` or `compactMessages()`; migrate session-backed
integrations to `compactSessionStream()` or `compactSession()`.

### Agent methods

| Method                          | Description                                           |
| ------------------------------- | ----------------------------------------------------- |
| `agent.query(prompt)`           | Streaming query, returns `AsyncGenerator<SDKMessage>` |
| `agent.prompt(text)`            | Blocking query, returns `Promise<QueryResult>`        |
| `agent.getMessageLog()`         | Append-only audit log of all emitted messages                  |
| `agent.compactStream()`          | Manually compact current history (protected tail), streams `compact` events, persists session |
| `agent.compact()`                | Non-streaming wrapper for `compactStream()`                    |
| `agent.getMessageHistory()`     | Engine's persistent history (post-compaction view)    |
| `agent.clear()`                 | Reset session                                         |
| `agent.interrupt()`             | Abort current query                                   |
| `agent.setModel(model)`         | Change model mid-session                              |
| `agent.setPermissionMode(mode)` | Change permission mode                                |
| `agent.getApiType()`            | Get current API type                                  |
| `agent.close()`                 | Close MCP connections, persist session                |

### Options

| Option               | Type                                    | Default                | Description                                                          |
| -------------------- | --------------------------------------- | ---------------------- | -------------------------------------------------------------------- |
| `apiType`            | `string`                                | auto-detected          | `'anthropic-messages'` or `'openai-completions'`                     |
| `model`              | `string`                                | `claude-sonnet-4-6`    | LLM model ID                                                         |
| `apiKey`             | `string`                                | `ZERONE_AGENT_API_KEY` env var | API key                                                              |
| `baseURL`            | `string`                                | —                      | Custom API endpoint                                                  |
| `cwd`                | `string`                                | `process.cwd()`        | Working directory                                                    |
| `agent`             | `AgentDefinition`                       | —                      | Main agent definition: `prompt` (system prompt), `appendPrompt`, `maxTurns` (default `10`), `capabilities` (Agent-local capability bundle — see [Subagent capability isolation](#subagent-capability-isolation-30)), `availableSkills` (root-only allowlist over the runtime skill registry). Stale wildcards, zero-match allow-lists, and zero-tool agents all log warnings |
| `customTools`        | `ToolDefinition[]`                      | —                      | Custom tools, merged with the built-in tool pool                     |
| `permissionMode`     | `string`                                | `bypassPermissions`    | `default` / `acceptEdits` / `dontAsk` / `bypassPermissions` / `plan` / `auto` |
| `canUseTool`         | `function`                              | —                      | Custom permission callback                                           |
| `maxSessionQueries` | `number`                                | —                      | Max queries included in LLM context; older queries trigger halved compaction |
| `autoCompactionProtectedQueries` | `number`                       | `4`                    | Retained protected queries for automatic token-threshold compaction (issue #122); explicit `compact()`/`compactStream()` args take precedence |
| `autoCompactionToolProtectedQueries` | `number`                     | `2`                    | Queries within the automatic-compaction tail keeping full tool_result payloads; oversized results outside the window are cleared |
| `maxBudgetUsd`       | `number`                                | —                      | Spending cap                                                         |
| `thinking`           | `ThinkingConfig`                        | —                      | Extended thinking: `enabled` (with `budgetTokens` — **Anthropic only: default 1024 when omitted**; OpenAI-compatible endpoints ignore the budget), `disabled` (**explicitly turns thinking off** — Anthropic native `{type:'disabled'}`). OpenAI-compatible `enabled`/`disabled` **both dual-send**: top-level `enable_thinking` (Bailian) + `chat_template_kwargs` (vLLM), same value — each endpoint reads the field it knows. `adaptive` (no field sent — server decides) |
| `effort`             | `string`                                | —                      | Reasoning effort: `low` / `medium` / `high` / `xhigh` / `max`; not sent unless set. OpenAI-compatible path: when thinking is disabled, sent as `none` — endpoints require agreement with `enable_thinking` (#170) |
| `mcpServers`         | `Record<string, McpServerConfig>`       | —                      | MCP server connections                                               |
| `subAgents`          | `Record<string, AgentDefinition>`       | —                      | Subagent definitions for Task/MultiTask; each entry owns its `capabilities` — never inherited from the parent |
| `hooks`              | `Record<string, Array<{ matcher?, hooks, timeout? }>>` | —            | Lifecycle hooks                                                      |
| `resume`             | `string`                                | —                      | Resume session by ID                                                 |
| `continue`           | `boolean`                               | `false`                | Continue most recent session                                         |
| `persistSession`     | `boolean`                               | `true`                 | Persist session to disk                                              |
| `sessionId`          | `string`                                | auto                   | Explicit session ID                                                  |
| `outputFormat`       | `{ type: 'json_schema', schema }`       | —                      | Structured output                                                    |
| `sandbox`            | `SandboxSettings`                       | —                      | Filesystem/network sandbox                                           |
| `settingSources`     | `SettingSource[]`                       | —                      | Load skills from `~/.agents/skills/` (`user`) and/or `${cwd}/.agents/skills/` (`project`) |
| `extraUserSkillDirs`     | `string[]`                          | —                      | Additional user-level skill directories (tagged `source='user'`)    |
| `autoDiscoverSkills` | `boolean`                               | `true`                 | Constructor-only; when `false`, skip automatic scans of `settingSources` skill roots during setup/resume and make `reloadSkills()` a no-op. `AGENTS.md` still loads via `settingSources`; manual `loadSkillsFromFilesystem()` and explicit/programmatic skills remain available |
| `env`                | `Record<string, string>`                | —                      | Environment variables                                                |
| `toolEnv`            | `Record<string, string \| undefined>`   | —                      | Environment variables passed to Bash/Grep subprocesses (default: merged with process.env) |
| `toolEnvInherit`     | `boolean`                               | `true`                 | When false, completely replaces process.env (use with toolEnv for fully isolated subprocess environment) |
| `abortController`    | `AbortController`                       | —                      | Cancellation controller                                              |

> **AGENTS.md size limit**: each file is capped at 32 KiB. Files exceeding this
> size are skipped; an `[ERROR]` message is injected into the system prompt in
> their place.

#### Automatic compaction retention (issue #122)

`autoCompactionProtectedQueries` / `autoCompactionToolProtectedQueries` control
the retention window of the **automatic** token-threshold compaction, with the
same meanings as the `protectedQueries` / `toolProtectedQueries` arguments of
`agent.compactStream()`. They do NOT affect:

- explicit `compact()` / `compactStream()` calls — passed arguments take
  precedence;
- the `maxSessionQueries` halved compaction (keeps its own formula);
- trigger thresholds, target occupancy, summary size, or retry strategy.

Both must be positive integers (validated at construction; omitting either
keeps the `4` / `2` defaults). Host-side policy example — post-compaction
occupancy scales with the retained tail, so smaller context windows warrant
smaller windows:

```ts
// Same wire model ID can resolve to different context windows (e.g. K3 256K
// vs K3 1M) — branch on the RESOLVED selection, not the model name.
const contextWindow = resolvedSelection.contextWindow
const sub1M = contextWindow < 1_000_000
const agent = new Agent({
  // ...
  autoCompactionProtectedQueries: sub1M ? 2 : 4,
  autoCompactionToolProtectedQueries: sub1M ? 1 : 2,
})
```

| Context window          | protectedQueries | toolProtectedQueries |
| ----------------------- | ---------------- | -------------------- |
| < 1,000,000 tokens      | 2                | 1                    |
| ≥ 1,000,000 tokens      | 4 (default)      | 2 (default)          |

### Subagent capability isolation (3.0)

Every agent operates on a **RuntimeEnvironment** (Runtime-global, inherited from
the session) plus its own **AgentCapabilities** (Agent-local, never inherited,
never fallen back):

```ts
interface AgentCapabilities {
  connectionTools?: ToolDefinition[]  // materialized MCP/connection tools (default [])
  customTools?: ToolDefinition[]      // default []
  skills?: SkillDefinition[]          // agent-owned skill set (default [] at spawn)
  allowedTools?: string[]             // gates built-in tools only
  disallowedTools?: string[]          // applies to the full merged pool
}
```

**Inherited (Runtime-global)** — provider, model, credentials, cwd, subprocess
env, runtime services (askUser / config / webSearch / webFetch / cron are
shared by reference), and the built-in tool implementations.

**Isolated (Agent-local)** — `prompt` / `appendPrompt` / `maxTurns` plus every
`capabilities` field. `child.X ?? parent.X` fallbacks do not exist: an unset
capability resolves to the child's own empty value, and siblings never see each
other's capabilities.

**Root agent merge rule** — the root agent's `capabilities` come from the
per-query effective definition (a `query()` override wins over constructor
config). Tool sources UNION with the top-level options, top-level first:

```text
connectionTools = [...mcpServers pool,         ...capabilities.connectionTools]
customTools     = [...AgentOptions.customTools, ...capabilities.customTools]
```

A same-name capability entry overrides its top-level twin (later-wins dedup).
`capabilities.skills` replaces the registry view **and the execution registry**
(an explicit set — including `[]` — rebuilds the Skill tool's registry from it,
spawn-symmetric; `[]` means no skills, never an inherited session registry);
an unset capability field falls back to the top-level behavior — the session
registry + allowlist view, where the registry may be a superset of the visible
list — never the other way around.

**Resolution order** (issue #72 — the Explore filter is a dynamic safety policy
on the final pool, not a static deny-list):

```text
built-in tools + caps.customTools + caps.connectionTools
  → allow-list (built-ins only) → deny-list (full merged pool)
  → [spawn] remove Task/MultiTask (nesting: depth 1) + AskUserQuestion/TodoWrite (parent-only, #154/#159)
  → [spawn·Explore] isReadOnly || Bash   ← write tools stay undiscoverable
  → lazy split (FindTool catalog)
```

**Spawn restrictions (#154/#159)** — every spawned SubAgent (both `Task` and
`MultiTask`, `General` and `Explore` modes) has `AskUserQuestion` removed
from its final tool pool: children cannot interrupt delegated work with
questions for the user. The child's system prompt is appended with a
no-questions notice telling it to make a reasonable assumption and report
uncertainty back to the parent instead. Parent agents keep
`AskUserQuestion` exactly as before.

`TodoWrite` is excluded from the same pool (#159) — pool removal only, no
prompt-notice change (the base prompt never names TodoWrite): a child
manages its own assignment, never the parent conversation's task list.
Parent agents keep `TodoWrite` as before.

MCP `annotations.readOnlyHint` maps to `isReadOnly`, so read-only MCP tools
work in Explore subagents and join the read-only concurrency batch.

The `findTool` registry is per-agent: every spawn gets a fresh catalog (a
subagent can never clobber the parent's deferred registry), while the parent's
activations persist across queries as before.

**Migration (2.x → 3.0)**

| 2.x | 3.0 |
|-----|-----|
| `AgentEnvironment` | `RuntimeEnvironment` + `AgentCapabilities` |
| `resolveAgent(env, def)` | `resolveAgent(runtime, capabilities, def, opts?)` |
| `def.allowedTools` / `def.disallowedTools` | `def.capabilities.allowedTools` / `.disallowedTools` |
| parent `customTools` / `mcpTools` flowing into subagents | explicit `entry.capabilities` (below) |
| subagent `availableSkills` (shared-registry filter) | `capabilities.skills: [...]` (agent-owned set) |
| `QueryEngineConfig.env` | `QueryEngineConfig.runtime` |

```ts
// 2.x: subagents implicitly inherited the parent's tool pools.
// 3.0: capabilities are explicit and isolated.
const agent = new Agent({
  subAgents: {
    researcher: {
      description: 'Research', prompt: '...',
      capabilities: {
        // Host-materialized connection tools — acquireMCPConnection's
        // refcounted pool reuses one connection across entries.
        connectionTools: hubConnections.researcher,
        customTools: [searchTool],
        allowedTools: ['Read', 'Grep', 'Glob', 'Bash', 'Skill', 'FindTool'],
      },
    },
  },
})
```

### MCP server transports

`mcpServers` entries are discriminated by either a `type` or `transport`
selector field (both names are accepted — `.agents/mcp.json` and provider docs
use both spellings). The SDK accepts the following values and infers the
transport when both selectors are omitted:

| Selector value               | Underlying transport                                | Required fields      |
| ---------------------------- | --------------------------------------------------- | -------------------- |
| `stdio`                      | `StdioClientTransport`                              | `command`            |
| `sse`                        | `SSEClientTransport` (legacy HTTP+SSE)              | `url`                |
| `streamable_http`            | `StreamableHTTPClientTransport` (canonical, spec)   | `url`                |
| `streamable-http`            | `StreamableHTTPClientTransport` (kebab-case alias)  | `url`                |
| `http`                       | `StreamableHTTPClientTransport` (backwards-compat)  | `url`                |
| _(omitted)_ + `command`      | `StdioClientTransport` (inferred)                   | `command`            |
| _(omitted)_ + `url`          | `StreamableHTTPClientTransport` (inferred)          | `url`                |

`streamable_http` / `streamable-http` / `http` are treated as equivalent — all
three instantiate `StreamableHTTPClientTransport`. If both `type` and
`transport` are present and normalize to different transport kinds, the SDK
fails fast with a conflict error. Unknown explicit values fail fast with a
clear error listing all supported aliases.

#### stdio working directory

`McpStdioConfig` accepts an optional `cwd` field that becomes the spawned
server's working directory. Relative `command` paths and relative entries in
`args` resolve against this directory.

| Source                                          | Resolution order |
| ----------------------------------------------- | ---------------- |
| `McpStdioConfig.cwd`                            | Wins             |
| `AgentOptions.cwd`                              | Fallback when server-level `cwd` is unset |
| _(neither set)_                                 | MCP SDK default (`process.cwd()` at spawn)   |

The Agent SDK injects `AgentOptions.cwd` into stdio server configs that do not
specify `cwd` explicitly — so a server like `{ command: 'npx', args: ['my-server'] }`
runs in the agent's workspace rather than the host process's directory. This
does not affect `sse` / Streamable HTTP transports.

#### stdio stderr policy

`McpStdioConfig` accepts an optional `stderr` field forwarded to the spawned
server process (issue #87):

| Value      | Behavior |
| ---------- | -------- |
| omitted    | Upstream MCP SDK default `"inherit"` — child stderr goes to the host process's stderr |
| `"ignore"` | Child stderr is discarded (for hosts with strict output boundaries) |

`"pipe"` is intentionally not exposed — the SDK offers no stderr consumer
(tracked in #78). The field participates in the connection pool key.

### Environment variables

| Variable                 | Description                                              |
| ------------------------ | -------------------------------------------------------- |
| `ZERONE_AGENT_API_KEY`       | API key (primary)                                        |
| `ZERONE_AGENT_AUTH_TOKEN`    | Alternative auth token                                   |
| `ZERONE_AGENT_API_TYPE`      | `anthropic-messages` (default) or `openai-completions`   |
| `ZERONE_AGENT_MODEL`         | Default model override                                   |
| `ZERONE_AGENT_BASE_URL`      | Custom API endpoint                                      |
| `ZERONE_AGENT_LEGACY_MAX_TOKENS` | OpenAI path only: `'1'`/`'true'` sends legacy `max_tokens` instead of `max_completion_tokens` |
| `ZERONE_AGENT_MCP_GRACE_MS`  | MCP server shutdown grace period in ms (default: 30000)  |

## Cron

Node-only subpath `@zerone-agent/agent-sdk/cron/node`. State lives under `<dataDir>/cron/` (default `~/.agents/cron/`): `tasks.json`, `executions.jsonl`, `execution-index.json`, and a single-writer `runtime.lock` (O_EXCL — a crash leaves it behind; the error names the path for manual cleanup).

### Online runtime

`createDefaultCronService({ dataDir?, resolveAgent, ... })` composes file storage + the Agent executor + the directory lock. `start()` acquires `runtime.lock`, recovers interrupted executions, and runs the scheduler; `stop()` drains and releases.

### Offline maintenance (issue #52)

```typescript
import { withCronMaintenanceSession } from '@zerone-agent/agent-sdk/cron/node'

await withCronMaintenanceSession({ dataDir }, async (service) => {
  await service.create({ cron: '0 16 * * *', prompt: 'Run the report' })
  const executions = await service.listExecutions({ limit: 50 })
})
```

Short-lived CRUD + execution-history access over the SAME directory: acquires the exact same `runtime.lock` (a running Runtime or another maintenance session fails fast), uses the same adapters and validation as the online service, never starts a Scheduler/timer/Agent executor, never runs startup recovery, and releases the lock when the callback settles. A service reference retained past the session refuses every operation.

## Memory (3.x)

Host-independent long-term memory: one deep `MemoryService` over a
transactional `MemoryStorage` seam (issue #61). Scopes: `global`, `user`,
`workspace`. Every mutation requires `expectedRevision` and commits audit
events atomically; capacity archival is deterministic (importance asc →
updatedAt asc → id asc) and lands in the same commit.

- `createMemoryService({ storage, budgets?, policy?, resolveWorkspace?, events?, diagnostics? })`
  — core entry; lifecycle `stopped → starting → running → stopping → stopped`
  (host owns it; Agents never start/stop it).
- `service.bind({ actor, sessionId?, workspace?, ... }, policy?)` → `MemorySession`
  (add/search/replace/remove/renderContext). A session reads global + user +
  its bound workspace only; `policy.writableScopes` narrows writes.
- `service.admin` — host-only: queryWorkspaces / queryRecords / mutate
  (create|update|archive|restore|delete|purge) / queryAudit.
- `runMemoryStorageConformance(name, factory, hooks?)` — reusable adapter test suite.
- `AgentOptions.memoryService` — present → deferred `Memory`/`MemorySearch`
  built-in tools are mounted (ADR 0005 `context.services.memory`); absent →
  neither tool exists. The SDK never injects memory into the prompt: hosts
  call `session.renderContext()` explicitly.
- Node adapter: `@zerone-agent/agent-sdk/memory/node` —
  `createDefaultMemoryService({ dataDir? })` stores under `<dataDir>/memory`
  (default `~/.agents/memory`) with single-writer lock, journal + checkpoint
  crash recovery, and purge redaction. Never creates data dirs implicitly.

**Test infrastructure** — `runMemoryStorageConformance` is TEST infrastructure:
it imports vitest lazily at call time and returns `Promise<void>` (await it at
the top level of a vitest test file). Merely importing the package root never
requires vitest; only consumers RUNNING the suite must install vitest
themselves (the SDK ships no vitest dependency).

**Journal recovery** — `loadMemoryState(memoryDir, diagnostics?)` takes an
optional `DiagnosticsSink` for torn-tail warnings (SDK-internal, not part of
the subpath exports).

**Behavior changes** — purely additive: no existing API is removed or changes
defaults; code written against earlier releases keeps compiling.

## Diagnostics sink (#78)

Hosts own ALL SDK diagnostic output by injecting a sink — no global console monkey-patching.

```ts
export interface DiagnosticsSink extends Logger {
  warn(msg: string, fields?: Record<string, unknown>, cause?: unknown): void
  error(msg: string, fields?: Record<string, unknown>, cause?: unknown): void
  child(fields: Record<string, unknown>): DiagnosticsSink
}
```

- **Injection**: `AgentOptions.logger` (widened to accept `Logger | DiagnosticsSink`); plain `Logger`s are auto-adapted — `warn` degrades to `error`, `cause` is dropped. One injection threads through engine/hooks/snapshot/tools/MCP/skills, and subagent child engines inherit it via the Task/MultiTask spawn pipeline. `CronService` (independently constructed) accepts `diagnostics?: DiagnosticsSink` — it takes precedence over the legacy string-based `onDiagnostic`. **Two layers (#78 R5)**: the agent-wide diagnostics sink is construction-only (`AgentOptions.logger`) — it owns provider/hooks/snapshot/tools/MCP/skills output for the agent's whole lifetime (the reused provider, HookRegistry and SnapshotEngine are construction-bound singletons, so a query-level sink could never consistently re-bind them). The pre-existing `QueryOverrides.logger` is preserved and stays **engine-scoped**: a query-level logger receives only that query's engine/tool-executor output, exactly as before #78 — it never re-binds the agent-wide sink.
- **Default**: `createDiagnosticsSink()` (console-backed). Byte rules: no prefix injection at the root (call sites keep their full existing message strings), `fields` prints as the second console argument only when defined, and **`cause` is never printed**.
- **Channel contract**: `fields` carries safe summaries only; `cause` is the raw error for the host's own consumption — this is the explicit boundary between "safe summary" and "raw error" (#78). `warn`/`error` always emit; `debug`/`trace` follow `LogLevel` (`AgentOptions.logLevel` still controls the default sink's filtering).

### Diagnostics behavior change (release-flagged)

Sites that previously printed underlying error text now emit a sanitized skeleton + `fields.errorType` (raw error on `cause`, or on the existing throw/return error channel): hook failures (`[Hook] <event> hook failed`), filesystem skills load/reload failures, SnapshotEngine timeout warnings, `executeSingleTool` errors. All other diagnostic output is byte-identical.

## Token usage contract (#149)

Normalized token usage is exposed on four host-reachable surfaces — the assistant
event's `usage`, the result event's `usage`, non-streaming `Agent.prompt()`'s
`QueryResult.usage`, and `QueryEngine.getUsage()` — sharing one contract:

| Field | Meaning |
|-------|---------|
| `input_tokens` | This LLM request's input. **Provider-specific**: the OpenAI shape **includes** cached input; the Anthropic shape **excludes** it (cache lives in the `cache_*` fields). Never sum across providers. |
| `output_tokens` | This LLM request's output. |
| `cache_creation_input_tokens?` | Cache-write tokens; absent = provider does not report that dimension (≠ zero writes). |
| `cache_read_input_tokens?` | Cache-read hits; absent/zero semantics as above. |
| `total_input_tokens` | **Authoritative input total: cache included, counted exactly once** (Anthropic = input + cache_read + cache_creation; OpenAI = `prompt_tokens`, which already includes cached). Read this instead of adding fields. |
| `totalInputTokens?` | **@deprecated alias of `total_input_tokens`** (identical value). Present only on the intermediate-event runtime objects; result-side surfaces never carry it. Kept for the entire v4.x line; removal only in a v5.0.0 major with a flagged changelog entry. |

**Why not to add fields yourself.** With OpenAI-shaped usage of 550k input
(including 535k cached) the naive `input + cache` reconstruction reports
1,085,100 — double-counting cache. `total_input_tokens` is 550k on every surface.

**Semantics.**
- **Per-request**: every surface describes a single LLM request (`total_input_tokens`'s
  "total" means total *input* including cache — never a cross-request cumulative). On the
  result surface, a request that reported no usage carries the previous value forward.
- **Missing vs zero**: `cache_*` absent ≠ zero. Absence shows up in exactly three
  documented shapes — only ② and ③ concern the total: ① a provider that never reports a
  `cache_*` dimension (those fields stay absent; `total_input_tokens` is still present);
  ② a result event on the early error paths (hook-blocked prompt, first-request failure)
  whose usage object is
  still the engine's initial two-field `{input_tokens, output_tokens}` — **present but
  without the total**; ③ a contract-violating provider whose assistant event carries no
  `usage` object at all. None of these is the norm: after any usage-bearing request the
  total is always present (possibly `0`).
- **Migration**: new code reads `total_input_tokens` only. `totalInputTokens` exists solely
  so hosts reading the intermediate event's camel field keep working unchanged.
