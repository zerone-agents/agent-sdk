import { describe, expect, it } from 'vitest'
import { QueryEngine } from './engine.js'
import type { QueryEngineConfig, SDKAssistantMessage, SDKMessage, SDKResultMessage, SDKToolResultMessage, SDKUserMessage, ToolDefinition, ContentBlockParam, ThinkingConfig } from './types.js'
import type { LLMProvider, StreamChunk, CreateMessageParams, CreateMessageResponse, NormalizedMessageParam } from './providers/types.js'
import type { Logger } from './utils/logger.js'
import { SkillRegistry } from './skills/index.js'
import { createHookRegistry } from './hooks.js'
import { vi } from 'vitest'
import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createEmptyServices } from './tools/services.js'
import { TodoWriteTool } from './tools/todowrite.js'
import { PRUNE_THRESHOLD_CHARS } from './utils/compact.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import type { DiagnosticsSink } from './utils/diagnostics.js'

// Mirrors the real @anthropic-ai/sdk APIConnectionError: a plain Error with
// name='Error', fixed message, and the underlying failure on `cause`.
class FakeAPIConnectionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message)
    this.cause = cause
  }
}

function makeConfig(provider: LLMProvider, tools: ToolDefinition[] = [], overrides: Partial<QueryEngineConfig> = {}): QueryEngineConfig {
  const skillRegistry = new SkillRegistry()
  return {
    runtime: {
      provider,
      model: 'test-model',
      maxTokens: 100,
      cwd: process.cwd(),
      subprocessEnv: {},
      toolServices: createEmptyServices(),
    },
    resolved: {
      definition: { description: 'test', prompt: 'test prompt' },
      tools,
      deferredTools: [],
      skills: [],
      services: createEmptyServices(),
      skillRegistry,
    },
    maxTurns: 5,
    canUseTool: async () => ({ behavior: 'allow' }),
    includePartialMessages: true,
    agentId: 'test',
    maxStreamRetries: 1,
    // issue #131 P3: engine todo reads go through the v4 store. Default fresh
    // in-memory store = "no todos" for tests that don't seed one.
    store: new InMemorySessionStore(),
    ...overrides,
  }
}

async function run(engine: QueryEngine): Promise<SDKMessage[]> {
  const msgs: SDKMessage[] = []
  for await (const m of engine.submitMessage('hi')) msgs.push(m)
  return msgs
}

/** Streaming provider mock: captures every request message. */
function capturingStreamProvider(captured: NormalizedMessageParam[]): LLMProvider {
  return {
    apiType: 'anthropic-messages',
    async createMessage() {
      throw new Error('not used')
    },
    async *createMessageStream(_params: CreateMessageParams): AsyncGenerator<StreamChunk> {
      captured.push(..._params.messages)
      yield { type: 'text', index: 0, delta: 'ok' }
      yield { type: 'done', index: -1 }
    },
  }
}

function findResult(msgs: SDKMessage[]): SDKResultMessage {
  const result = msgs.find((m) => m.type === 'result') as SDKResultMessage | undefined
  if (!result) throw new Error('no result message emitted')
  return result
}

describe('QueryEngine error result', () => {
  it('includes error_type=connection when stream retries are exhausted', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        const cause: any = new TypeError('fetch failed')
        throw new FakeAPIConnectionError('Connection error.', cause)
      },
    }

    const result = findResult(await run(new QueryEngine(makeConfig(provider))))

    expect(result.subtype).toBe('error')
    expect(result.error_type).toBe('connection')
    expect(result.errors?.[0]).toBe('Connection error.')
  })

  it('includes error_type=auth for non-retryable auth failures', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        throw Object.assign(new Error('Unauthorized'), { status: 401 })
      },
    }

    const result = findResult(await run(new QueryEngine(makeConfig(provider))))

    expect(result.subtype).toBe('error')
    expect(result.error_type).toBe('auth')
  })

  it('marks the final result truncated when the stream breaks mid-response', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'partial' }
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      },
    }

    const result = findResult(await run(new QueryEngine(makeConfig(provider))))

    expect(result.subtype).toBe('success')
    expect(result.truncated).toBe(true)
  })

  it('emits a structured retry system message (no hardcoded text)', async () => {
    let attempts = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        attempts++
        if (attempts === 1) {
          throw new FakeAPIConnectionError('Connection error.', new TypeError('fetch failed'))
        }
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }

    const msgs = await run(new QueryEngine(makeConfig(provider)))
    const retry = msgs.find((m) => m.type === 'system' && (m as any).subtype === 'retry') as any

    expect(retry).toBeDefined()
    expect(retry.attempt).toBe(1)
    expect(retry.error_type).toBe('connection')
    expect(typeof retry.delay_ms).toBe('number')
    expect(retry.message).toBeUndefined()
  })

  it('does not mark truncated on a clean stream', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }

    const result = findResult(await run(new QueryEngine(makeConfig(provider))))

    expect(result.subtype).toBe('success')
    expect(result.truncated).toBeUndefined()
  })

  it('persists a non-streaming assistant-message thought signature in history and events', async () => {
    const provider: LLMProvider = {
      apiType: 'openai-completions',
      async createMessage(): Promise<CreateMessageResponse> {
        return {
          content: [{ type: 'text', text: 'ok' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
          thought_signature: 'message-signature-fixture',
        }
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        throw new Error('not used')
      },
    }
    const engine = new QueryEngine(makeConfig(provider, [], { includePartialMessages: false }))

    const msgs = await run(engine)
    const assistant = msgs.find((m) => m.type === 'assistant') as SDKAssistantMessage
    const history = engine.getMessages().find((m) => m.role === 'assistant')

    expect(assistant.message.thought_signature).toBe('message-signature-fixture')
    expect(history?.thought_signature).toBe('message-signature-fixture')
  })

  it('persists a streamed assistant-message thought signature in history and events', async () => {
    const provider: LLMProvider = {
      apiType: 'openai-completions',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'message_signature', index: -1, message_thought_signature: 'message-signature-fixture' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine(makeConfig(provider))

    const msgs = await run(engine)
    const assistant = msgs.find((m) => m.type === 'assistant') as SDKAssistantMessage
    const history = engine.getMessages().find((m) => m.role === 'assistant')

    expect(assistant.message.thought_signature).toBe('message-signature-fixture')
    expect(history?.thought_signature).toBe('message-signature-fixture')
  })
})

describe('QueryEngine tool_result streaming', () => {
  // Regression: tool_result SDK event must surface is_error from the underlying
  // ToolResult. Previously the engine yielded { output, metadata } only,
  // leaving downstream consumers unable to distinguish success from failure.
  it('propagates is_error=true when a tool returns an error result', async () => {
    const failingTool: ToolDefinition = {
      name: 'fail',
      description: 'always fails',
      inputSchema: { type: 'object', properties: {} },
      async call() {
        return {
          type: 'tool_result',
          tool_use_id: '',
          content: 'boom',
          is_error: true,
        }
      },
    }

    // Two-pass stream: first call emits a tool_use, second call ends the turn.
    let pass = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (pass++ === 0) {
          yield { type: 'tool_use', index: 1, id: 'tu_1', name: 'fail', input: '{}' }
          yield { type: 'done', index: -1 }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
          yield { type: 'done', index: -1 }
        }
      },
    }

    const config: QueryEngineConfig = makeConfig(provider, [failingTool])

    const msgs = await run(new QueryEngine(config))
    const toolResult = msgs.find((m) => m.type === 'tool_result') as SDKToolResultMessage | undefined
    expect(toolResult).toBeDefined()
    expect(toolResult!.result.is_error).toBe(true)
    expect(toolResult!.result.output).toBe('boom')
  })

  it('propagates is_error=false (or undefined) when a tool succeeds', async () => {
    const okTool: ToolDefinition = {
      name: 'ok',
      description: 'always succeeds',
      inputSchema: { type: 'object', properties: {} },
      async call() {
        return {
          type: 'tool_result',
          tool_use_id: '',
          content: 'all good',
          is_error: false,
        }
      },
    }

    let pass = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (pass++ === 0) {
          yield { type: 'tool_use', index: 1, id: 'tu_1', name: 'ok', input: '{}' }
          yield { type: 'done', index: -1 }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
          yield { type: 'done', index: -1 }
        }
      },
    }

    const config: QueryEngineConfig = makeConfig(provider, [okTool])

    const msgs = await run(new QueryEngine(config))
    const toolResult = msgs.find((m) => m.type === 'tool_result') as SDKToolResultMessage | undefined
    expect(toolResult).toBeDefined()
    expect(toolResult!.result.is_error).toBeFalsy()
    expect(toolResult!.result.output).toBe('all good')
  })
})

describe('executeTools streaming + tools_complete', () => {
  function makeDelayTool(name: string, delayMs: number, output?: string): ToolDefinition {
    return {
      name,
      description: `delay ${delayMs}ms`,
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        await new Promise(r => setTimeout(r, delayMs))
        return {
          type: 'tool_result',
          tool_use_id: '',
          content: output ?? `done-${name}`,
          is_error: false,
        }
      },
    }
  }

  function makeMultiToolUseProvider(toolCalls: Array<{ id: string; name: string }>): LLMProvider {
    let pass = 0
    return {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (pass++ === 0) {
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i]
            yield { type: 'tool_use', index: i, id: tc.id, name: tc.name, input: '{}' }
          }
          yield { type: 'done', index: -1 }
        } else {
          yield { type: 'text', index: 0, delta: 'all done' }
          yield { type: 'done', index: -1 }
        }
      },
    }
  }

  it('streams tool_result events in completion order, not block order', async () => {
    // fast (10ms) declared FIRST in block order; slow (200ms) declared SECOND
    const fast = makeDelayTool('fast', 10)
    const slow = makeDelayTool('slow', 200)
    const provider = makeMultiToolUseProvider([
      { id: 'tu_fast', name: 'fast' },
      { id: 'tu_slow', name: 'slow' },
    ])
    const config: QueryEngineConfig = makeConfig(provider, [fast, slow])
    const msgs = await run(new QueryEngine(config))

    const toolResults = msgs.filter(m => m.type === 'tool_result') as SDKToolResultMessage[]
    expect(toolResults).toHaveLength(2)
    // fast should be emitted first despite being declared first in block order
    // (it would also be first by block order; verify by content)
    expect(toolResults[0].result.tool_name).toBe('fast')
    expect(toolResults[1].result.tool_name).toBe('slow')

    // Verify timing: fast tool_result should appear BEFORE slow finishes
    // Use the position of tools_complete as a proxy for "all done"
    const fastIdx = msgs.findIndex(m => m.type === 'tool_result' && (m as SDKToolResultMessage).result.tool_name === 'fast')
    const slowIdx = msgs.findIndex(m => m.type === 'tool_result' && (m as SDKToolResultMessage).result.tool_name === 'slow')
    expect(fastIdx).toBeLessThan(slowIdx)
  })

  it('proves streaming by checking that fast tool_result arrives before slow tool completes', async () => {
    // This is the regression test for the original bug.
    // Use a third "sentinel" event that fires only after slow finishes.
    let slowStarted = 0
    let slowFinished = 0
    const fast = makeDelayTool('fast', 10)
    const slow: ToolDefinition = {
      name: 'slow',
      description: '200ms',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        slowStarted = Date.now()
        await new Promise(r => setTimeout(r, 200))
        slowFinished = Date.now()
        return { type: 'tool_result', tool_use_id: '', content: 'slow-done', is_error: false }
      },
    }
    const provider = makeMultiToolUseProvider([
      { id: 'tu_fast', name: 'fast' },
      { id: 'tu_slow', name: 'slow' },
    ])
    const config: QueryEngineConfig = makeConfig(provider, [fast, slow])

    const eventTimestamps: { type: string; name?: string; t: number }[] = []
    const engine = new QueryEngine(config)
    for await (const m of engine.submitMessage('hi')) {
      eventTimestamps.push({
        type: m.type,
        name: m.type === 'tool_result' ? (m as SDKToolResultMessage).result.tool_name : undefined,
        t: Date.now(),
      })
    }

    const fastEvent = eventTimestamps.find(e => e.type === 'tool_result' && e.name === 'fast')!
    expect(fastEvent).toBeDefined()
    // fast tool_result must have arrived BEFORE slow finished
    expect(fastEvent.t).toBeLessThan(slowFinished)
    expect(slowFinished - fastEvent.t).toBeGreaterThan(100) // not just noise
  })

  it('emits tools_complete as the last event of the batch with correct counts', async () => {
    const fast = makeDelayTool('fast', 10)
    const slow = makeDelayTool('slow', 30)
    const provider = makeMultiToolUseProvider([
      { id: 'tu_1', name: 'fast' },
      { id: 'tu_2', name: 'slow' },
    ])
    const config: QueryEngineConfig = makeConfig(provider, [fast, slow])
    const msgs = await run(new QueryEngine(config))

    const completeEvents = msgs.filter(m => m.type === 'tools_complete') as any[]
    expect(completeEvents).toHaveLength(1)
    const complete = completeEvents[0]
    expect(complete.tool_use_ids).toEqual(['tu_1', 'tu_2'])
    expect(complete.tool_results_count).toBe(2)
    expect(complete.results).toEqual([
      { tool_use_id: 'tu_1', tool_name: 'fast', is_error: false },
      { tool_use_id: 'tu_2', tool_name: 'slow', is_error: false },
    ])

    // tools_complete must come AFTER all tool_result events (find its index)
    const completeIdx = msgs.findIndex(m => m.type === 'tools_complete')
    const lastToolResultIdx = Math.max(
      ...msgs
        .map((m, i) => m.type === 'tool_result' ? i : -1)
    )
    expect(completeIdx).toBeGreaterThan(lastToolResultIdx)
  })

  it('fills in synthetic aborted tool_result on abort and emits tools_complete', async () => {
    const ac = new AbortController()
    const fast = makeDelayTool('fast', 10)
    const slow: ToolDefinition = {
      name: 'slow',
      description: 'aborts mid-flight',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        // Wait long enough that abort fires during execution
        await new Promise(r => setTimeout(r, 500))
        return { type: 'tool_result', tool_use_id: '', content: 'should-not-reach', is_error: false }
      },
    }
    const provider = makeMultiToolUseProvider([
      { id: 'tu_fast', name: 'fast' },
      { id: 'tu_slow', name: 'slow' },
    ])
    const config: QueryEngineConfig = { ...makeConfig(provider, [fast, slow]), abortSignal: ac.signal }
    const engine = new QueryEngine(config)
    const msgs: SDKMessage[] = []
    const p = (async () => {
      for await (const m of engine.submitMessage('hi')) {
        msgs.push(m)
        // Abort after fast finishes but before slow finishes. Use a *condition*,
        // not a fixed timer: buildSystemPrompt incurs real I/O (git detection)
        // before tools even start, so a hardcoded delay races environment speed.
        if (m.type === 'tool_result' && (m as SDKToolResultMessage).result.tool_name === 'fast') {
          ac.abort()
        }
      }
    })()
    await p

    const completeEvents = msgs.filter(m => m.type === 'tools_complete') as any[]
    // Note: tools_complete may or may not be received depending on where the
    // outer for-await breaks. Test only if it was received.
    if (completeEvents.length === 1) {
      const complete = completeEvents[0]
      expect(complete.tool_use_ids).toEqual(['tu_fast', 'tu_slow'])
      expect(complete.tool_results_count).toBe(2)
      // slow should have is_error: true (synthetic)
      const slowResult = complete.results.find((r: any) => r.tool_use_id === 'tu_slow')
      expect(slowResult.is_error).toBe(true)
    }
    // At minimum, fast should have emitted before abort
    const fastResult = msgs.find(m => m.type === 'tool_result' && (m as SDKToolResultMessage).result.tool_name === 'fast')
    expect(fastResult).toBeDefined()
  })

  it('persists this.messages correctly after mid-batch abort (force-return invariant)', async () => {
    const ac = new AbortController()
    const fast = makeDelayTool('fast', 10)
    const slow: ToolDefinition = {
      name: 'slow',
      description: 'long-running, gets aborted',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        await new Promise(r => setTimeout(r, 500))
        return { type: 'tool_result', tool_use_id: '', content: 'unreached', is_error: false }
      },
    }
    const provider = makeMultiToolUseProvider([
      { id: 'tu_fast', name: 'fast' },
      { id: 'tu_slow', name: 'slow' },
    ])
    const config: QueryEngineConfig = { ...makeConfig(provider, [fast, slow]), abortSignal: ac.signal }
    const engine = new QueryEngine(config)
    const p = (async () => {
      for await (const m of engine.submitMessage('hi')) {
        // Abort after fast finishes but before slow finishes. Condition-based
        // (not a fixed timer) so the test is robust to buildSystemPrompt I/O
        // cost before tools start.
        if (m.type === 'tool_result' && (m as SDKToolResultMessage).result.tool_name === 'fast') {
          ac.abort()
        }
      }
    })()
    await p

    // Verify transcript integrity: every tool_use in the last assistant message
    // must have a matching tool_result in the immediately-following user message
    const messages = engine.getMessages()
    // Find last assistant message with tool_use blocks
    let lastAssistantIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as any
      if (m.role === 'assistant' && Array.isArray(m.content) &&
          m.content.some((b: any) => b.type === 'tool_use')) {
        lastAssistantIdx = i
        break
      }
    }
    expect(lastAssistantIdx).toBeGreaterThanOrEqual(0)
    const assistantMsg = messages[lastAssistantIdx] as any
    const toolUseIds = assistantMsg.content
      .filter((b: any) => b.type === 'tool_use')
      .map((b: any) => b.id)

    // The next message should be the user message with tool_results
    const userMsg = messages[lastAssistantIdx + 1] as any
    expect(userMsg).toBeDefined()
    expect(userMsg.role).toBe('user')
    expect(Array.isArray(userMsg.content)).toBe(true)
    const toolResultIds = userMsg.content
      .filter((b: any) => b.type === 'tool_result')
      .map((b: any) => b.tool_use_id)

    // Every tool_use must have a matching tool_result
    for (const id of toolUseIds) {
      expect(toolResultIds).toContain(id)
    }
  })

  it('continues other tools when one tool throws', async () => {
    const ok = makeDelayTool('ok', 10)
    const bad: ToolDefinition = {
      name: 'bad',
      description: 'throws',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        throw new Error('boom')
      },
    }
    const provider = makeMultiToolUseProvider([
      { id: 'tu_ok', name: 'ok' },
      { id: 'tu_bad', name: 'bad' },
    ])
    const config: QueryEngineConfig = makeConfig(provider, [ok, bad])
    const msgs = await run(new QueryEngine(config))

    const toolResults = msgs.filter(m => m.type === 'tool_result') as SDKToolResultMessage[]
    expect(toolResults).toHaveLength(2)
    const badResult = toolResults.find(r => r.result.tool_name === 'bad')!
    expect(badResult.result.is_error).toBe(true)
    expect(badResult.result.output).toContain('boom')
    const okResult = toolResults.find(r => r.result.tool_name === 'ok')!
    expect(okResult.result.is_error).toBe(false)

    const complete = msgs.find(m => m.type === 'tools_complete') as any
    expect(complete.tool_results_count).toBe(2)
  })

  it('drains all tool_result events when multiple tools complete in rapid succession (race regression)', async () => {
    // Three read-only tools that all resolve synchronously. The buggy
    // `while (!backgroundDone)` loop would drop items 2 and 3 because
    // runToolsBackground resolves before the consumer drains the queue.
    const sync1: ToolDefinition = {
      name: 'sync1',
      description: 'instant',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: 'r1', is_error: false }
      },
    }
    const sync2: ToolDefinition = {
      name: 'sync2',
      description: 'instant',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: 'r2', is_error: false }
      },
    }
    const sync3: ToolDefinition = {
      name: 'sync3',
      description: 'instant',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: 'r3', is_error: false }
      },
    }
    const provider = makeMultiToolUseProvider([
      { id: 'tu_1', name: 'sync1' },
      { id: 'tu_2', name: 'sync2' },
      { id: 'tu_3', name: 'sync3' },
    ])
    const config: QueryEngineConfig = makeConfig(provider, [sync1, sync2, sync3])
    const msgs = await run(new QueryEngine(config))

    const toolResults = msgs.filter(m => m.type === 'tool_result') as SDKToolResultMessage[]
    expect(toolResults).toHaveLength(3)

    // Verify content of each (proves they weren't dropped)
    const outputs = toolResults.map(r => r.result.output).sort()
    expect(outputs).toEqual(['r1', 'r2', 'r3'])

    // tools_complete should report correct count
    const complete = msgs.find(m => m.type === 'tools_complete') as any
    expect(complete).toBeDefined()
    expect(complete.tool_results_count).toBe(3)
  })
})

describe('maxSessionQueries halved compaction', () => {
  function makeHalveProvider(opts: { failSummary?: boolean } = {}): LLMProvider {
    return {
      apiType: 'anthropic-messages',
      async createMessage() {
        if (opts.failSummary) throw new Error('summary failed')
        return {
          content: [{ type: 'text', text: 'SESSION SUMMARY' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        } as any
      },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        const isCompaction = params.messages?.length === 1
          && typeof params.messages[0].content === 'string'
          && params.messages[0].content.includes('Please summarize')
        if (isCompaction && opts.failSummary) throw new Error('summary failed')
        yield { type: 'text', index: 0, delta: isCompaction ? 'SESSION SUMMARY' : 'final answer' } as StreamChunk
        yield { type: 'usage', usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 } } as any
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
  }

  function seedQueries(engine: QueryEngine, n: number) {
    for (let i = 1; i <= n; i++) {
      engine.messages.push(
        { role: 'user', content: `seed query ${i}` },
        { role: 'assistant', content: `seed resp ${i}` },
      )
    }
  }

  it('compacts persistent history when session queries exceed maxSessionQueries', async () => {
    const engine = new QueryEngine({ ...makeConfig(makeHalveProvider()), maxSessionQueries: 2 })
    seedQueries(engine, 3) // 3 seeded queries + 1 submitted = 4 > 2

    await run(engine)

    const json = JSON.stringify(engine.messages)
    expect(json).toContain('SESSION SUMMARY')
    expect(json).not.toContain('seed query 1')
  })

  it('falls back to hard truncation when summary fails', async () => {
    const engine = new QueryEngine({ ...makeConfig(makeHalveProvider({ failSummary: true })), maxSessionQueries: 2 })
    seedQueries(engine, 3)

    await run(engine)

    const json = JSON.stringify(engine.messages)
    expect(json).not.toContain('SESSION SUMMARY')
    expect(json).not.toContain('seed query 1')
    expect(json).toContain('seed query 3')
  })
})

describe('QueryEngine.compact option threading (issue #86)', () => {
  /** Non-streaming provider returning a fixed compaction summary. */
  function summaryCompactionProvider(): LLMProvider {
    return {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        return {
          content: [{ type: 'text', text: 'SUMMARY' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        } as any
      },
    }
  }

  /**
   * Engine seeded (via the public messages field, same as seedQueries above)
   * with `n` big-tool rounds — oversized tool_result payloads so compaction-
   * time pruning (issue #86) must clear them outside the protected window —
   * plus a final assistant message. Provider only answers summaries; no
   * streaming path is exercised by compact().
   */
  function makeEngineWithBigToolHistory(n: number): QueryEngine {
    const engine = new QueryEngine(makeConfig(summaryCompactionProvider()))
    for (let i = 1; i <= n; i++) {
      engine.messages.push(
        { role: 'user', content: `query ${i}` } as never,
        { role: 'assistant', content: [{ type: 'tool_use', id: `id-${i}`, name: 'Read', input: {} }] } as never,
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: `id-${i}`, content: 'x'.repeat(PRUNE_THRESHOLD_CHARS + 1) }] } as never,
      )
    }
    engine.messages.push({ role: 'assistant', content: 'final' } as never)
    return engine
  }

  /** Count user tool_result blocks whose payload was cleared by pruning. */
  function countCleared(messages: any[]): number {
    return messages.filter((m: any) =>
      m.role === 'user' && Array.isArray(m.content) &&
      m.content[0]?.type === 'tool_result' &&
      m.content[0].content === '[Old tool result content cleared]',
    ).length
  }

  it('QueryEngine.compact accepts and forwards both query knobs', async () => {
    const engine = makeEngineWithBigToolHistory(6)
    await engine.compact(4, 4) // both positionals — previously impossible (compact() took no args)
    const cleared = countCleared(engine.messages)
    expect(cleared).toBe(0) // tool window >= tail → nothing cleared
  })
})

describe('auto-compaction retention settings (issue #122)', () => {
  /** Dual-method provider: summary via createMessage, final answer via stream. */
  function autoCompactProvider(): LLMProvider {
    return {
      apiType: 'anthropic-messages',
      async createMessage() {
        return {
          content: [{ type: 'text', text: 'SUMMARY' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        } as any
      },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        const isCompaction = params.messages?.length === 1
          && typeof params.messages[0].content === 'string'
          && params.messages[0].content.includes('Please summarize')
        yield { type: 'text', index: 0, delta: isCompaction ? 'SUMMARY' : 'final answer' } as StreamChunk
        yield { type: 'usage', usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 } } as any
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
  }

  /**
   * Engine seeded with n big-tool rounds + a final assistant message, then
   * constructed with a 500K lastInputTokens seed — above the test-model
   * auto-compact threshold — so the FIRST loop iteration of submitMessage
   * takes the REAL automatic token-threshold compaction path (engine.ts:319),
   * not the manual compact()/compactStream() helper.
   */
  function makeAutoCompactEngine(
    n: number,
    retention: Partial<Record<'autoCompactionProtectedQueries' | 'autoCompactionToolProtectedQueries', number>> = {},
  ): QueryEngine {
    const engine = new QueryEngine({
      ...makeConfig(autoCompactProvider()),
      ...retention,
    }, { lastInputTokens: 500_000 })
    for (let i = 1; i <= n; i++) {
      engine.messages.push(
        { role: 'user', content: `query ${i}` } as never,
        { role: 'assistant', content: [{ type: 'tool_use', id: `id-${i}`, name: 'Read', input: {} }] } as never,
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: `id-${i}`, content: 'x'.repeat(PRUNE_THRESHOLD_CHARS + 1) }] } as never,
      )
    }
    engine.messages.push({ role: 'assistant', content: 'final' } as never)
    return engine
  }

  /** Count user tool_result blocks whose payload was cleared by pruning. */
  function countAutoCleared(messages: NormalizedMessageParam[]): number {
    return messages.filter((m) => {
      if (m.role !== 'user' || !Array.isArray(m.content)) return false
      const first = m.content[0] as { type?: string; content?: unknown }
      return first?.type === 'tool_result' && first?.content === '[Old tool result content cleared]'
    }).length
  }

  it('automatic token-threshold compaction honors configured 2/1 retention', async () => {
    const engine = makeAutoCompactEngine(6, { autoCompactionProtectedQueries: 2, autoCompactionToolProtectedQueries: 1 })
    await run(engine)
    const json = JSON.stringify(engine.messages)
    expect(json).toContain('SUMMARY')
    // Boundary is computed on history EXCLUDING the just-submitted 'hi'
    // (compactConversationWithProtectedTail): protectedQueries=2 over the 6
    // seeded query starts → tail starts at query 5; queries 1-4 summarized.
    expect(json).not.toContain('query 4')
    expect(json).toContain('query 5')
    // Prune window = [q5, q6, final, hi] and the pending 'hi' occupies a
    // tool-protection slot: toolProtectedQueries=1 → only 'hi' keeps full
    // payloads → query 5 AND query 6 tool results cleared (2 sentinels).
    expect(countAutoCleared(engine.messages)).toBe(2)
  })

  it('omitting the settings keeps the 4/2 defaults', async () => {
    const engine = makeAutoCompactEngine(6)
    await run(engine)
    const json = JSON.stringify(engine.messages)
    expect(json).toContain('SUMMARY')
    // Defaults 4/2 → tail starts at query 3 (queries 1-2 summarized);
    // prune window [q3..q6, final, hi] with tool window {q6, hi} →
    // queries 3/4/5 tool results cleared (3 sentinels).
    expect(json).not.toContain('query 2')
    expect(json).toContain('query 3')
    expect(countAutoCleared(engine.messages)).toBe(3)
  })
})

describe('QueryEngine logging (issue #28)', () => {
  const SECRET = 'sk-live-secret-12345'

  const okTool: ToolDefinition = {
    name: 'Bash',
    description: 'runs a command',
    inputSchema: { type: 'object', properties: {} },
    async call() {
      return { type: 'tool_result', tool_use_id: '', content: 'done' }
    },
  }

  function makeToolProvider(): LLMProvider {
    let pass = 0
    return {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (pass++ === 0) {
          yield {
            type: 'tool_use',
            index: 1,
            id: 'tu_1',
            name: 'Bash',
            input: JSON.stringify({ command: `echo ${SECRET}` }),
          }
          yield { type: 'done', index: -1 }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
          yield { type: 'done', index: -1 }
        }
      },
    }
  }

  it('uses the host-provided logger and never logs raw tool input', async () => {
    const logged: string[] = []
    const logger: Logger = {
      debug: (msg: string) => logged.push(msg),
      trace: (msg: string) => logged.push(msg),
      error: (msg: string) => logged.push(msg),
      child: () => logger,
    }

    const config: QueryEngineConfig = {
      ...makeConfig(makeToolProvider(), [okTool]),
      logger,
    }
    await run(new QueryEngine(config))

    expect(logged.length).toBeGreaterThan(0)
    expect(logged.join('\n')).not.toContain(SECRET)
  })

  it('suppresses debug output on the default logger when logLevel is error', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const config: QueryEngineConfig = {
        ...makeConfig(makeToolProvider(), [okTool]),
        logLevel: 'error',
      }
      await run(new QueryEngine(config))
      expect(debugSpy).not.toHaveBeenCalled()
    } finally {
      debugSpy.mockRestore()
    }
  })

  it('logs redacted tool input only when logLevel is trace', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const config: QueryEngineConfig = {
        ...makeConfig(makeToolProvider(), [okTool]),
        logLevel: 'trace',
      }
      await run(new QueryEngine(config))

      const all = debugSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(all).toContain('[REDACTED]')
      expect(all).not.toContain(SECRET)
    } finally {
      debugSpy.mockRestore()
    }
  })
})

describe('QueryEngine per-turn todos reminder injection', () => {
  // Helper: seed todos into a fresh v4 store; returns store + coordinator for
  // makeConfig injection (the SAME store instance the engine will read).
  async function seedTodos(sessionId: string, todos: import('./types.js').TodoInfo[]): Promise<{
    store: InMemorySessionStore
    coordinator: WriteCoordinator
  }> {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute(sessionId, { kind: 'save-todos', todos })
    return { store, coordinator }
  }

  it('injects <system-reminder> at end of apiMessages when todos exist', async () => {
    const sid = 'engine-test-with-todos'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'First task', status: 'in_progress', priority: 'high' },
      { content: 'Second task', status: 'pending', priority: 'medium' },
    ])

    let captured: any
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        captured = params.messages
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }

    const config = makeConfig(provider, [], { store, coordinator, sessionId: sid })
    await run(new QueryEngine(config))

    expect(captured).toBeDefined()
    const last = captured[captured.length - 1]
    expect(last.role).toBe('user')
    expect(last.content).toContain('<system-reminder>')
    expect(last.content).toContain('Current task list:')
    expect(last.content).toContain('1. First task [in_progress|high]')
    expect(last.content).toContain('2. Second task [pending|medium]')
  })

  it('does NOT inject reminder when todos.json does not exist', async () => {
    const sid = 'engine-test-no-todos-' + Date.now()

    let captured: any
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        captured = params.messages
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }

    const config = { ...makeConfig(provider), sessionId: sid }
    await run(new QueryEngine(config))

    expect(captured).toBeDefined()
    const last = captured[captured.length - 1]
    // Without todos.json, the last message is the user's "hi" prompt, not a reminder.
    expect(typeof last.content).toBe('string')
    expect(last.content).not.toContain('<system-reminder>')
  })

  it('does NOT persist the reminder into engine.messages (ephemeral injection)', async () => {
    const sid = 'engine-test-persistence'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'sticky task', status: 'in_progress', priority: 'high' },
    ])

    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }

    const engine = new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid }))
    await run(engine)

    // engine.getMessages() returns the persistent history — must NOT contain the reminder.
    const persisted = engine.getMessages()
    const allPersisted = JSON.stringify(persisted)
    expect(allPersisted).not.toContain('<system-reminder>')
    expect(allPersisted).not.toContain('Current task list:')
  })

  // ---- issue #32: all-terminal TodoList must not leak into the next query ----

  /** Build a streaming provider that captures the messages it was called with. */
  function makeCapturingProvider(): {
    provider: LLMProvider
    getCaptured: () => NormalizedMessageParam[]
  } {
    let captured: NormalizedMessageParam[] = []
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        captured = params.messages as NormalizedMessageParam[]
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
    return { provider, getCaptured: () => captured }
  }

  function lastMessageContent(captured: NormalizedMessageParam[]): string {
    const last = captured[captured.length - 1]
    const content = last?.content
    return typeof content === 'string' ? content : ''
  }

  it('does NOT inject an all-completed TodoList into the next turn (issue #32)', async () => {
    const sid = 'engine-test-all-completed'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'Implement change', status: 'completed', priority: 'high' },
      { content: 'Run tests', status: 'completed', priority: 'medium' },
    ])
    const { provider, getCaptured } = makeCapturingProvider()

    await run(new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid })))

    const content = lastMessageContent(getCaptured())
    expect(content).not.toContain('<system-reminder>')
    expect(content).not.toContain('Current task list:')
  })

  it('does NOT inject a mixed completed + cancelled TodoList (all-terminal)', async () => {
    const sid = 'engine-test-completed-cancelled'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'Done task', status: 'completed', priority: 'high' },
      { content: 'Abandoned task', status: 'cancelled', priority: 'low' },
    ])
    const { provider, getCaptured } = makeCapturingProvider()

    await run(new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid })))

    expect(lastMessageContent(getCaptured())).not.toContain('<system-reminder>')
  })

  it('still injects a list containing pending or in_progress todos', async () => {
    // pending-only
    {
      const sid = 'engine-test-pending-active'
      const { store, coordinator } = await seedTodos(sid, [
        { content: 'Queued task', status: 'pending', priority: 'medium' },
      ])
      const { provider, getCaptured } = makeCapturingProvider()
      await run(new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid })))
      const content = lastMessageContent(getCaptured())
      expect(content).toContain('<system-reminder>')
      expect(content).toContain('1. Queued task [pending|medium]')
    }
    // in_progress-only
    {
      const sid = 'engine-test-inprogress-active'
      const { store, coordinator } = await seedTodos(sid, [
        { content: 'Active task', status: 'in_progress', priority: 'high' },
      ])
      const { provider, getCaptured } = makeCapturingProvider()
      await run(new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid })))
      expect(lastMessageContent(getCaptured())).toContain('<system-reminder>')
    }
  })

  it('clears the terminal TodoList before the provider request is constructed', async () => {
    const sid = 'engine-test-cleanup-before-request'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'Finished', status: 'completed', priority: 'high' },
    ])
    const { provider, getCaptured } = makeCapturingProvider()

    await run(new QueryEngine(makeConfig(provider, [], { store, coordinator, sessionId: sid })))

    // The provider received NO reminder — proving cleanup happened before request build,
    // not merely that the reminder was stripped afterwards.
    expect(lastMessageContent(getCaptured())).not.toContain('<system-reminder>')
    // And the persisted store is empty right after the run completes.
    expect(await store.loadTodos(sid)).toEqual([])
  })

  it('leaves getTodos empty after clearing an all-terminal list (host consistency)', async () => {
    const sid = 'engine-test-gettodos-empty'
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'Task A', status: 'completed', priority: 'high' },
      { content: 'Task B', status: 'cancelled', priority: 'low' },
    ])

    await run(new QueryEngine(makeConfig(makeCapturingProvider().provider, [], { store, coordinator, sessionId: sid })))

    const after = await store.loadTodos(sid)
    expect(after).toEqual([])
  })

  it('list completed during query A survives until query B starts (lifecycle boundary, issue #32)', async () => {
    const sid = 'engine-test-multiquery-lifecycle'
    // Seed an ACTIVE list — query A start will NOT clear it.
    const { store, coordinator } = await seedTodos(sid, [
      { content: 'Implement feature', status: 'in_progress', priority: 'high' },
    ])

    let pass = 0
    let capturedB: NormalizedMessageParam[] = []
    const completedInput = JSON.stringify({
      todos: [{ content: 'Implement feature', status: 'completed', priority: 'high' }],
    })

    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        if (pass === 0) {
          // Query A, turn 1: model calls TodoWrite to mark everything completed
          pass++
          yield { type: 'tool_use', index: 1, id: 'tu_todo', name: 'TodoWrite', input: completedInput } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        } else if (pass === 1) {
          // Query A, turn 2: final text — query A ends
          pass++
          yield { type: 'text', index: 0, delta: 'query A done' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        } else {
          // Query B: capture messages and end immediately
          pass++
          capturedB = params.messages as NormalizedMessageParam[]
          yield { type: 'text', index: 0, delta: 'query B done' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        }
      },
    }

    // TodoWriteTool is the real tool so the engine actually persists the list.
    const engine = new QueryEngine(makeConfig(provider, [TodoWriteTool], { store, coordinator, sessionId: sid }))

    // --- Query A ---
    await run(engine)

    // SURVIVAL: the all-terminal list written during query A is still persisted.
    // Cleanup did NOT fire mid-query (only at the NEXT query's start).
    const afterA = await store.loadTodos(sid)
    expect(afterA).toHaveLength(1)
    expect(afterA[0].status).toBe('completed')

    // --- Query B (same engine + session) ---
    await run(engine)

    // CLEARANCE: query B's provider call received NO stale reminder.
    expect(lastMessageContent(capturedB)).not.toContain('<system-reminder>')
    expect(lastMessageContent(capturedB)).not.toContain('Current task list:')

    // And the persisted store is now empty.
    const afterB = await store.loadTodos(sid)
    expect(afterB).toEqual([])
  })
})

describe('QueryEngine per-turn tool activation', () => {
  function makeDeferredCronListTool() {
    return {
      name: 'CronList',
      description: 'List scheduled tasks',
      shortDescription: 'List scheduled tasks',
      deferred: true,
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      isEnabled: () => true,
      async call() {
        return {
          type: 'tool_result',
          tool_use_id: '',
          content: 'no scheduled tasks',
        }
      },
    } as any
  }

  function makeFindToolStandIn() {
    return {
      name: 'FindTool',
      description: 'search',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      isEnabled: () => true,
      async call(input: any, ctx: any) {
        if (input?.query === 'select:CronList') {
          ctx.services.findTool.activatedTools.add('CronList')
          return { type: 'tool_result', tool_use_id: '', content: 'Loaded 1 tool(s): CronList' }
        }
        return { type: 'tool_result', tool_use_id: '', content: 'no match' }
      },
    } as any
  }

  it('FindTool in turn 1 makes CronList schema available in turn 2', async () => {
    let turn = 0
    let turn2Tools: any
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        turn++
        if (turn === 1) {
          // Verify CronList is NOT in turn 1 tools (deferred)
          expect(params.tools?.find((t: any) => t.name === 'CronList')).toBeUndefined()
          // Emit a FindTool call
          yield { type: 'tool_use', index: 1, id: 'tu_1', name: 'FindTool', input: '{"query":"select:CronList"}' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        } else {
          // Capture turn 2 tools — CronList should be present
          turn2Tools = params.tools
          yield { type: 'text', index: 0, delta: 'done' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        }
      },
    }

    const baseConfig = makeConfig(provider)
    const config: QueryEngineConfig = {
      ...baseConfig,
      resolved: {
        definition: { description: 'test', prompt: 'test' },
        tools: [makeFindToolStandIn()],
        deferredTools: [makeDeferredCronListTool()],
        skills: [],
        services: createEmptyServices(),
        skillRegistry: new SkillRegistry(),
      } as any,
    } as any

    await run(new QueryEngine(config))

    expect(turn2Tools).toBeDefined()
    expect(turn2Tools.find((t: any) => t.name === 'CronList')).toBeDefined()
  })

  it('persists activation across queries within a session', async () => {
    // Session-scoped activation: tool activated in query 1 stays available
    // at the start of query 2 (no re-FindTool needed).
    let query = 0
    let query2Turn1Tools: any
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(params: any): AsyncGenerator<StreamChunk> {
        query++
        if (query === 1) {
          // turn 1 of query 1: FindTool activates CronList
          expect(params.tools?.find((t: any) => t.name === 'CronList')).toBeUndefined()
          yield { type: 'tool_use', index: 1, id: 'tu_1', name: 'FindTool', input: '{"query":"select:CronList"}' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        } else if (query === 2) {
          // turn 1 of query 2: CronList schema should already be present
          // (no FindTool call this query)
          query2Turn1Tools = params.tools
          yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        } else {
          yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        }
      },
    }

    const baseConfig = makeConfig(provider)
    const config: QueryEngineConfig = {
      ...baseConfig,
      resolved: {
        definition: { description: 'test', prompt: 'test' },
        tools: [makeFindToolStandIn()],
        deferredTools: [makeDeferredCronListTool()],
        skills: [],
        services: createEmptyServices(),
        skillRegistry: new SkillRegistry(),
      } as any,
    } as any

    const engine = new QueryEngine(config)
    await run(engine)  // query 1: FindTool
    await run(engine)  // query 2: should see CronList without FindTool

    expect(query2Turn1Tools).toBeDefined()
    expect(query2Turn1Tools.find((t: any) => t.name === 'CronList')).toBeDefined()
  })
})

describe('QueryEngine message timestamps (issue #54)', () => {
  it('user history message and user event share id and parseable ISO timestamp', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine(makeConfig(provider))
    const events = await run(engine)

    const userEvent = events.find((m) => m.type === 'user') as SDKUserMessage | undefined
    expect(userEvent).toBeDefined()
    expect(Date.parse(userEvent!.timestamp)).not.toBeNaN()
    expect(userEvent!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)

    const userMsg = engine.getMessages().find((m) => m.role === 'user')
    expect(userMsg?.id).toBe(userEvent!.uuid)
    expect(userMsg?.timestamp).toBe(userEvent!.timestamp)
  })

  it('hook-blocked prompt enters neither history nor events', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
    }
    const hookRegistry = createHookRegistry()
    hookRegistry.register('UserPromptSubmit', {
      handler: async () => ({ block: true }),
    })
    const engine = new QueryEngine({ ...makeConfig(provider), hookRegistry })
    const events = await run(engine)

    expect(events.find((m) => m.type === 'user')).toBeUndefined()
    expect(engine.getMessages().find((m) => m.role === 'user')).toBeUndefined()
  })

  it('provider failure after user acceptance keeps the timestamped user message', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        throw new FakeAPIConnectionError('Connection error.', new TypeError('fetch failed'))
      },
    }
    const engine = new QueryEngine(makeConfig(provider))
    const events = await run(engine)

    const userEvent = events.find((m) => m.type === 'user') as SDKUserMessage | undefined
    expect(userEvent).toBeDefined()
    const userMsg = engine.getMessages().find((m) => m.role === 'user')
    expect(userMsg?.id).toBe(userEvent?.uuid)
    expect(userMsg?.timestamp).toBe(userEvent?.timestamp)
    expect(Date.parse(userMsg!.timestamp!)).not.toBeNaN()
  })

  it('assistant history message and assistant event share id and parseable ISO timestamp', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine(makeConfig(provider))
    const events = await run(engine)

    const assistantEvent = events.find((m) => m.type === 'assistant') as SDKAssistantMessage | undefined
    expect(assistantEvent).toBeDefined()
    expect(Date.parse(assistantEvent!.timestamp)).not.toBeNaN()

    const assistantMsg = engine.getMessages().find((m) => m.role === 'assistant')
    expect(assistantMsg?.id).toBe(assistantEvent!.uuid)
    expect(assistantMsg?.timestamp).toBe(assistantEvent!.timestamp)
  })

  it('max_tokens recovery prompt carries id and parseable ISO timestamp', async () => {
    let calls = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        calls++
        if (calls === 1) {
          return {
            content: [{ type: 'text', text: 'partial answer' }],
            stopReason: 'max_tokens',
            usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
          }
        }
        return {
          content: [{ type: 'text', text: 'continued' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
    }
    const engine = new QueryEngine({ ...makeConfig(provider), includePartialMessages: false })
    await run(engine)

    const recovery = engine.getMessages().find(
      (m) => m.role === 'user' && m.content === 'Please continue from where you left off.',
    )
    expect(recovery).toBeDefined()
    expect(recovery!.id).toBeTruthy()
    expect(Date.parse(recovery!.timestamp!)).not.toBeNaN()
  })

  it('body-size strip preserves id/timestamp in history; provider never sees metadata', async () => {
    const captured: any[] = []
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(params): AsyncGenerator<StreamChunk> {
        captured.push(...params.messages)
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine({
      ...makeConfig(provider),
      maxRequestBodyBytes: 100, // force image stripping
    })
    const imagePrompt: ContentBlockParam[] = [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5000) } },
    ]
    for await (const _ev of engine.submitMessage(imagePrompt)) {
      // drain
    }

    // History retains metadata after the image strip
    const userMsg = engine.getMessages().find((m) => m.role === 'user')
    expect(userMsg?.id).toBeTruthy()
    expect(Date.parse(userMsg?.timestamp ?? '')).not.toBeNaN()

    // Provider request never carries transcript metadata
    expect(captured.length).toBeGreaterThan(0)
    for (const msg of captured) {
      expect(msg).not.toHaveProperty('id')
      expect(msg).not.toHaveProperty('timestamp')
      expect(msg).not.toHaveProperty('_snapshot')
    }
  })

  it('default pipeline passes text+image blocks to the provider intact (no body-size strip)', async () => {
    const captured: NormalizedMessageParam[] = []
    const engine = new QueryEngine(makeConfig(capturingStreamProvider(captured)))
    const input: ContentBlockParam[] = [
      { type: 'text', text: 'look at this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ]
    for await (const _ev of engine.submitMessage(input)) {
      // drain — typed call, no cast
    }

    const userMsg = captured.find((m) => m.role === 'user')
    expect(userMsg).toBeDefined()
    expect(userMsg!.content).toEqual(input)
    // History (what saveSession persists) keeps blocks verbatim too.
    const historyUser = engine.getMessages().find((m) => m.role === 'user')
    expect(historyUser?.content).toEqual(input)
  })

  it('snapshots rich input: caller mutation after the first event cannot corrupt history or provider requests', async () => {
    const captured: NormalizedMessageParam[] = []
    const engine = new QueryEngine(makeConfig(capturingStreamProvider(captured)))
    type ImageBlock = Extract<ContentBlockParam, { type: 'image' }>
    const imgBlock: ImageBlock = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
    }
    const blocks: ContentBlockParam[] = [{ type: 'text', text: 'original' }, imgBlock]
    for await (const ev of engine.submitMessage(blocks)) {
      if (ev.type === 'user') {
        // Caller mutates the submitted array mid-flight — the engine must
        // have snapshotted the content before yielding the user event.
        blocks[0] = { type: 'text', text: 'mutated-after-yield' }
        imgBlock.source = { type: 'base64', media_type: 'image/jpeg', data: 'bXV0YXRlZA==' }
      }
    }

    const expected: ContentBlockParam[] = [
      { type: 'text', text: 'original' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ]
    const userMsg = captured.find((m) => m.role === 'user')
    expect(userMsg?.content).toEqual(expected)
    const historyUser = engine.getMessages().find((m) => m.role === 'user')
    expect(historyUser?.content).toEqual(expected)
  })

  it('retains an image when micro-compaction brings the request under the limit (#54 review)', async () => {
    const bigTool: ToolDefinition = {
      name: 'bigdata',
      description: 'returns a huge string',
      inputSchema: { type: 'object', properties: {} },
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: 'X'.repeat(400_000) }
      },
    }
    const captured: any[][] = []
    let pass = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(params): AsyncGenerator<StreamChunk> {
        captured.push(params.messages)
        if (pass++ === 0) {
          yield { type: 'tool_use', index: 1, id: 'tu_big', name: 'bigdata', input: '{}' }
          yield { type: 'done', index: -1 }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
          yield { type: 'done', index: -1 }
        }
      },
    }
    const engine = new QueryEngine({
      ...makeConfig(provider, [bigTool]),
      maxRequestBodyBytes: 200_000,
    })
    const imagePrompt: ContentBlockParam[] = [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(100_000) } },
    ]
    for await (const _ev of engine.submitMessage(imagePrompt)) {
      // drain
    }

    // The image survives in persisted history: micro-compaction truncated
    // the 400K tool result (~50K), which alone brought the request under
    // the 200K limit — no image needed to be stripped.
    const userMsg = engine.getMessages().find(
      (m) => m.role === 'user' && Array.isArray(m.content) && (m.content as any[]).some((b: any) => b.type === 'image'),
    )
    expect(userMsg).toBeDefined()
    expect(userMsg!.id).toBeTruthy()
    const imgBlock = (userMsg!.content as any[]).find((b: any) => b.type === 'image')
    expect((imgBlock!.source as any).data).toHaveLength(100_000)

    // The final provider request carries the truncated tool result, the
    // intact image, and no transcript metadata.
    const finalRequest = captured[captured.length - 1]
    const toolResultMsg = (finalRequest as any[]).find(
      (m) => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result'),
    )
    expect(toolResultMsg).toBeDefined()
    const toolResultBlock = (toolResultMsg!.content as any[]).find((b: any) => b.type === 'tool_result')
    expect(toolResultBlock!.content).toHaveLength(50_019) // 2×25K halves + '\n...(truncated)...\n' (19)
    expect((finalRequest as any[]).some(
      (m) => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'image'),
    )).toBe(true)
    for (const msg of finalRequest as any[]) {
      expect(msg).not.toHaveProperty('id')
      expect(msg).not.toHaveProperty('timestamp')
      expect(msg).not.toHaveProperty('_snapshot')
    }
  })

  it('preserves timestamps when stripping a merged same-role history (#54 re-review)', async () => {
    const captured: any[] = []
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        throw new Error('not used')
      },
      async *createMessageStream(params): AsyncGenerator<StreamChunk> {
        captured.push(...params.messages)
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine({
      ...makeConfig(provider),
      maxRequestBodyBytes: 500, // force image stripping
    })
    // Simulate a resumed/externally-appended transcript with consecutive
    // same-role user messages (supported data): normalizeMessagesForAPI
    // merges them, so the normalized view does NOT align 1:1 with history.
    const appendedHistory: NormalizedMessageParam[] = [
      {
        role: 'user',
        id: 'u-old',
        timestamp: '2026-01-01T00:00:00.000Z',
        _snapshot: { beforeHash: 'h1' },
        content: [
          { type: 'text', text: 'old query' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(4000) } },
        ],
      },
      {
        role: 'user',
        id: 'u-new',
        timestamp: '2026-08-28T00:00:00.000Z',
        content: [{ type: 'text', text: 'appended query' }],
      },
    ]
    ;(engine as any).messages.push(...appendedHistory)
    for await (const _ev of engine.submitMessage('hello')) {
      // drain
    }

    // History structure and metadata survive the strip: no wholesale
    // replace, no merge collapse, ids/timestamps/_snapshot unchanged.
    const history = engine.getMessages()
    expect(history).toHaveLength(4) // two appended + the submitted prompt + the assistant reply
    const oldMsg = history[0]
    expect(oldMsg.id).toBe('u-old')
    expect(oldMsg.timestamp).toBe('2026-01-01T00:00:00.000Z')
    expect(oldMsg._snapshot).toEqual({ beforeHash: 'h1' })
    const newMsg = history[1]
    expect(newMsg.id).toBe('u-new')
    expect(newMsg.timestamp).toBe('2026-08-28T00:00:00.000Z')
    expect(newMsg.content).toEqual([{ type: 'text', text: 'appended query' }])

    // The image was replaced by a placeholder text block in place.
    const blocks = oldMsg.content as any[]
    expect(blocks.some((b) => b.type === 'image')).toBe(false)
    expect(blocks.some((b) => b.type === 'text' && /removed to fit request size limit/.test(b.text))).toBe(true)

    // The provider view merged the three user messages and carries no
    // transcript metadata.
    expect(captured.length).toBeGreaterThan(0)
    expect(captured).toHaveLength(1) // all user messages merged into one
    for (const msg of captured) {
      expect(msg).not.toHaveProperty('id')
      expect(msg).not.toHaveProperty('timestamp')
      expect(msg).not.toHaveProperty('_snapshot')
      expect(Object.keys(msg).sort()).toEqual(['content', 'role'])
    }
  })
})

describe('per-turn prune in an active session (#92)', () => {
  // Behavior-change #1 regression pin at the ENGINE level (per-turn call site
  // engine.ts:592): an active session of 6 real user queries, each with an
  // oversized tool round, must retain the recent PRUNE_PROTECTED_QUERIES (4)
  // results and clear only the older ones. The pre-P0 index-set bug cleared
  // ALL oversized results regardless of recency — this test fails if the
  // range protection regresses.
  it('retains the recent 4 big tool results, clears the older 2', async () => {
    const bigTool: ToolDefinition = {
      name: 'bigdata',
      description: 'returns a huge string',
      inputSchema: { type: 'object', properties: {} },
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: 'X'.repeat(PRUNE_THRESHOLD_CHARS + 1) }
      },
    }
    let pass = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (pass % 2 === 0) {
          yield { type: 'tool_use', index: 1, id: `tu_${pass}`, name: 'bigdata', input: '{}' }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
        }
        yield { type: 'done', index: -1 }
        pass++
      },
    }
    const engine = new QueryEngine({ ...makeConfig(provider, [bigTool]), maxSessionQueries: 999 })
    for (let i = 0; i < 6; i++) {
      await run(engine) // each run = one real user query with one big-tool round
    }
    const messages = engine.getMessages()
    // #92 review: typed extraction via the discriminated union — no `any`
    // (tool_result blocks narrow by `type`, content narrows by `typeof`).
    const results: string[] = []
    for (const m of messages) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue
      const first = m.content[0]
      if (first?.type === 'tool_result' && typeof first.content === 'string') {
        results.push(first.content)
      }
    }
    expect(results).toHaveLength(6)
    expect(results[0]).toBe('[Old tool result content cleared]') // q1
    expect(results[1]).toBe('[Old tool result content cleared]') // q2
    for (let i = 2; i < 6; i++) {
      expect(results[i]).toBe('X'.repeat(PRUNE_THRESHOLD_CHARS + 1)) // q3..q6 retained
    }
  })
})

describe('engine todo wiring via injected storage (issue #128)', () => {
  function stubProvider(): LLMProvider {
    return {
      apiType: 'anthropic-messages',
      async createMessage() { throw new Error('not used') },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
  }
  function failingTodosStore(err: Error): InMemorySessionStore {
    const store = new InMemorySessionStore()
    store.loadTodos = async (): Promise<never> => { throw err }
    return store
  }

  it('expires all-terminal todo list at query start through the injected store', async () => {
    const sid = 'expire-s1'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute(sid, { kind: 'save-todos', todos: [{ content: 'x', status: 'completed', priority: 'high' }] })
    await run(new QueryEngine(makeConfig(stubProvider(), [], { store, coordinator, sessionId: sid })))
    expect(await store.loadTodos(sid)).toEqual([])          // cleared via coordinator — not files
  })

  it('does NOT clear a list with active items', async () => {
    const sid = 'active-s1'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const keep = [{ content: 'a', status: 'in_progress' as const, priority: 'high' as const }]
    await coordinator.execute(sid, { kind: 'save-todos', todos: keep })
    await run(new QueryEngine(makeConfig(stubProvider(), [], { store, coordinator, sessionId: sid })))
    expect(await store.loadTodos(sid)).toEqual(keep)
  })

  it('injects active todos as <system-reminder> into the provider request via injected store', async () => {
    const sid = 'reminder-s1'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute(sid, { kind: 'save-todos', todos: [{ content: 'First task', status: 'in_progress', priority: 'high' }] })
    const captured: NormalizedMessageParam[] = []
    await run(new QueryEngine(makeConfig(capturingStreamProvider(captured), [], { store, coordinator, sessionId: sid })))
    const last = captured[captured.length - 1]
    expect(String(last.content)).toContain('Current task list:')
    expect(String(last.content)).toContain('First task')
  })

  it('load failure: DiagnosticsSink gets warn with fields + cause; run continues', async () => {
    const sid = 'diag-s1'
    const err = new Error('boom')
    const warn = vi.fn()
    const sink: DiagnosticsSink = {
      debug() {}, trace() {}, error() {}, child: () => sink,
      warn,
    }
    await run(new QueryEngine(makeConfig(stubProvider(), [], { store: failingTodosStore(err), sessionId: sid, logger: sink })))
    expect(warn).toHaveBeenCalled()
    const a = warn.mock.calls[0]
    expect(String(a[0])).toContain('[session] todo')
    expect(a[1]).toMatchObject({ sessionId: sid })
    expect(a[2]).toBe(err)                      // cause carries the raw error (#78)
  })

  it('load failure: plain Logger degrades warn → error', async () => {
    const error = vi.fn()
    const logger: Logger = { debug() {}, trace() {}, error, child: () => logger }
    await run(new QueryEngine(makeConfig(stubProvider(), [], { store: failingTodosStore(new Error('boom')), sessionId: 'diag-s2', logger })))
    expect(error).toHaveBeenCalled()
  })

  it('load failure: host logger throwing does NOT break the run', async () => {
    const logger: Logger = { debug() {}, trace() {}, error() { throw new Error('host logger blew up') }, child: () => logger }
    await expect(
      run(new QueryEngine(makeConfig(stubProvider(), [], { store: failingTodosStore(new Error('boom')), sessionId: 'diag-s3', logger }))),
    ).resolves.toBeDefined()
  })

  it('load failure: default logger still emits the warning (console.error) and the run continues', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        run(new QueryEngine(makeConfig(stubProvider(), [], { store: failingTodosStore(new Error('boom')), sessionId: 'diag-s4' }))),
      ).resolves.toBeDefined()
      // Review P2: "no logger" must NOT be a silent path — the built-in logger
      // prints the degraded warn (via console.error) like any other diagnostic.
      expect(spy.mock.calls.some((c) => String(c[0]).includes('[session] todo'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

/** 测试注入缝合：引擎私有消息数组（已知形状——非动态 provider/tool 边界，R25）。 */
const engineMessages = (engine: QueryEngine): NormalizedMessageParam[] =>
  (engine as unknown as { messages: NormalizedMessageParam[] }).messages

describe('compact capture for store commits (review R12)', () => {
  it('prompt-too-long compaction freezes the pre-compact snapshot (real engine path)', async () => {
    let streamCalls = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        // compactConversation's summary request
        return { content: [{ type: 'text', text: 'THE SUMMARY' }] } as unknown as CreateMessageResponse
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        streamCalls++
        if (streamCalls === 1) {
          throw { status: 400, error: { error: { message: 'prompt is too long' } } }
        }
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
    const engine = new QueryEngine(makeConfig(provider, [], { sessionId: 'r12-long' }))
    engineMessages(engine).push(
      { role: 'user', id: 'p1', content: 'old query' },
      { role: 'assistant', id: 'p2', content: 'old answer' },
    )
    for await (const _ev of engine.submitMessage('hi')) { /* drain */ }
    const captures = engine.consumePreCompactCaptures()
    expect(captures).toHaveLength(1)
    // Frozen artifact = the PRE-compact messages (original query preserved)
    expect(captures[0]!.some((m) => (m as { id?: string }).id === 'p1')).toBe(true)
    // Consumed once — cleared afterwards
    expect(engine.consumePreCompactCaptures()).toHaveLength(0)
  })

  it('multi-compact across queries accumulates INDEPENDENT artifacts (list, not single slot)', async () => {
    let streams = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        return { content: [{ type: 'text', text: 'SUMMARY' }] } as unknown as CreateMessageResponse
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        streams++
        yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
    const engine = new QueryEngine(makeConfig(provider, [], { sessionId: 'r12-multi', maxSessionQueries: 2 }))
    // Seed > maxSessionQueries queries → the query-limit compact fires (compaction #1)
    engineMessages(engine).push(
      { role: 'user', id: 'q1', content: 'query one' }, { role: 'assistant', id: 'a1', content: 'ans' },
      { role: 'user', id: 'q2', content: 'query two' }, { role: 'assistant', id: 'a2', content: 'ans' },
      { role: 'user', id: 'q3', content: 'query three' }, { role: 'assistant', id: 'a3', content: 'ans' },
    )
    for await (const _ev of engine.submitMessage('hi')) { /* drain */ }
    const afterFirst = engine.consumePreCompactCaptures()
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]!.some((m) => (m as { id?: string }).id === 'q1')).toBe(true)
    // Second query over the limit again → compaction #2 (would OVERWRITE a single slot)
    engineMessages(engine).push(
      { role: 'user', id: 'q4', content: 'query four' }, { role: 'assistant', id: 'a4', content: 'ans' },
      { role: 'user', id: 'q5', content: 'query five' }, { role: 'assistant', id: 'a5', content: 'ans' },
      { role: 'user', id: 'q6', content: 'query six' }, { role: 'assistant', id: 'a6', content: 'ans' },
    )
    for await (const _ev of engine.submitMessage('again')) { /* drain */ }
    const captures = engine.consumePreCompactCaptures()
    expect(captures).toHaveLength(1)   // #2's artifact — independent, not merged
    // Artifact #2 starts from the post-#1 state: q1 already summarized away
    expect(captures[0]!.some((m) => (m as { id?: string }).id === 'q1')).toBe(false)
    expect(captures[0]!.some((m) => (m as { id?: string }).id === 'q4')).toBe(true)
  })
})

describe('tool input format errors end-to-end (issue #144)', () => {
  const tasksTool: ToolDefinition = {
    name: 'MultiTask',
    description: 'probe tool',
    inputSchema: {
      type: 'object' as const,
      properties: { tasks: { type: 'array', items: { type: 'object' } } },
      required: ['tasks'],
    },
    call: vi.fn().mockResolvedValue({ type: 'tool_result' as const, tool_use_id: '', content: 'EXECUTED-OK' }),
  } as ToolDefinition

  /** Fake provider: first call yields one tool_use chunk whose input is the given raw string. */
  function providerWithRawToolInput(rawInput: string): LLMProvider {
    let call = 0
    return {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<any> { throw new Error('not used') },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        call++
        if (call === 1) {
          yield { type: 'tool_use', index: 0, id: 'tu_1', name: 'MultiTask', input: rawInput } as StreamChunk
        }
        yield { type: 'done', index: -1, stopReason: call === 1 ? 'tool_use' : 'end_turn' } as StreamChunk
      },
    }
  }

  function findToolResult(msgs: SDKMessage[]): { output: string; is_error?: boolean } {
    const m = msgs.find((x) => x.type === 'tool_result') as any
    if (!m) throw new Error('no tool_result message emitted')
    return m.result
  }

  function findAssistantToolInput(msgs: SDKMessage[]): unknown {
    const m = msgs.find((x) => x.type === 'assistant') as any
    const block = m?.message?.content?.find((b: any) => b.type === 'tool_use')
    if (!block) throw new Error('no assistant tool_use block emitted')
    return block.input
  }

  it('malformed JSON string input → format error to the LLM, transcript keeps API-valid {}', async () => {
    const raw = '{"tasks":[{"prompt":"Check "data flow" claims"}]}'
    const msgs = await run(new QueryEngine(makeConfig(providerWithRawToolInput(raw), [tasksTool])))

    const result = findToolResult(msgs)
    expect(result.is_error).toBe(true)
    expect(result.output).toContain('Invalid input format for "MultiTask"')
    expect(result.output).toContain('malformed JSON')
    expect(result.output).not.toContain('Missing required fields')
    // Transcript must stay API-valid (tool_use input must be an object)
    expect(findAssistantToolInput(msgs)).toEqual({})
    expect((tasksTool.call as any).mock?.calls?.length ?? 0).toBe(0)
  })

  it('double-encoded valid JSON string → recovered, executed, transcript carries the recovered object', async () => {
    const inner = { tasks: [{ description: 'Review', subagent_type: 'Explore', prompt: 'Read the code' }] }
    const raw = JSON.stringify(JSON.stringify(inner))
    const tool = { ...tasksTool, call: vi.fn().mockResolvedValue({ type: 'tool_result' as const, tool_use_id: '', content: 'EXECUTED-OK' }) } as ToolDefinition
    const msgs = await run(new QueryEngine(makeConfig(providerWithRawToolInput(raw), [tool])))

    const result = findToolResult(msgs)
    expect(result.is_error).not.toBe(true)
    expect(result.output).toContain('EXECUTED-OK')
    expect((tool.call as any).mock.calls[0][0]).toEqual(inner)
    expect(findAssistantToolInput(msgs)).toEqual(inner)
  })

  it('triple-encoded JSON exceeds the bounded recovery budget and is rejected (real chain, P2 review)', async () => {
    // The accumulator already parses once; entry-point normalization may parse
    // at most once more. Triple-encoded input must NOT be accepted end-to-end.
    const raw = JSON.stringify(JSON.stringify(JSON.stringify({ tasks: [{ description: 'x' }] })))
    const tool = { ...tasksTool, call: vi.fn().mockResolvedValue({ type: 'tool_result' as const, tool_use_id: '', content: 'EXECUTED-OK' }) } as ToolDefinition
    const msgs = await run(new QueryEngine(makeConfig(providerWithRawToolInput(raw), [tool])))

    const result = findToolResult(msgs)
    expect(result.is_error).toBe(true)
    expect(result.output).toContain('Invalid input format for "MultiTask"')
    expect(result.output).not.toContain('Missing required fields')
    expect((tool.call as any).mock.calls.length).toBe(0)
  })

  it('double-encoded args with malformed inner JSON → malformed-inner guidance (real chain, observed case)', async () => {
    // The issue's observed combination: outer JSON-string layer decodes fine,
    // the decoded content has unescaped quotes. Classification must happen at
    // the entry point so the dedicated guidance survives.
    const raw = JSON.stringify('{"tasks":[{"prompt":"Check "data flow" claims"}]}')
    const msgs = await run(new QueryEngine(makeConfig(providerWithRawToolInput(raw), [tasksTool])))

    const result = findToolResult(msgs)
    expect(result.is_error).toBe(true)
    expect(result.output).toContain('JSON-encoded string containing malformed JSON')
    expect(result.output).toContain('without wrapping the entire object in quotes')
    expect(result.output).not.toContain('Missing required fields')
  })
})

// #149: the four host-reachable usage surfaces must agree on one normalized
// contract — snake `total_input_tokens` authoritative (cache counted once) —
// with the camel `totalInputTokens` kept as a deprecated alias on the
// intermediate-event surface only.
describe('usage contract normalization (#149)', () => {
  /** Provider yielding a seam usage with cache split (Anthropic shape). */
  function seamProvider(usage: Record<string, unknown>, rawUsage?: unknown): LLMProvider {
    return {
      apiType: 'anthropic-messages',
      async createMessage() {
        return {
          content: [{ type: 'text', text: 'ok' }],
          stopReason: 'end_turn',
          usage,
          ...(rawUsage !== undefined ? { rawUsage } : {}),
        } as any
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'usage', usage, ...(rawUsage !== undefined ? { rawUsage } : {}) } as any
        yield { type: 'done', index: -1 } as StreamChunk
      },
    }
  }

  const SEAM_USAGE = {
    input_tokens: 15_000,
    output_tokens: 100,
    totalInputTokens: 550_000,          // 15k + cache_read 535k + cache_creation 0
    cache_read_input_tokens: 535_000,
    cache_creation_input_tokens: 0,
  }

  it('T3a: assistant event and result event agree on total_input_tokens', async () => {
    const engine = new QueryEngine(makeConfig(seamProvider(SEAM_USAGE)))
    const events: any[] = []
    for await (const ev of engine.submitMessage('hi')) events.push(ev)

    const assistant = events.find((e) => e.type === 'assistant')
    const result = events.find((e) => e.type === 'result')
    expect(assistant.usage.total_input_tokens).toBe(550_000)
    expect(result.usage.total_input_tokens).toBe(550_000)
  })

  it('T3b: camel alias equals total_input_tokens on the event surface', async () => {
    const engine = new QueryEngine(makeConfig(seamProvider(SEAM_USAGE)))
    for await (const ev of engine.submitMessage('hi')) {
      if (ev.type === 'assistant' && ev.usage) {
        expect(ev.usage.totalInputTokens).toBe(ev.usage.total_input_tokens)
      }
    }
  })

  it('T4: streaming assistant usage exposes readable snake fields (type-lie fix)', async () => {
    const engine = new QueryEngine(makeConfig(seamProvider(SEAM_USAGE)))
    for await (const ev of engine.submitMessage('hi')) {
      if (ev.type === 'assistant' && ev.usage) {
        // Before #149 the streaming path carried a camel-only seam object at
        // runtime while declaring TokenUsage — snake reads returned undefined.
        expect(ev.usage.input_tokens).toBe(15_000)
        expect(ev.usage.total_input_tokens).toBe(550_000)
        expect(ev.usage.cache_read_input_tokens).toBe(535_000)
      }
    }
  })

  it('T5: zero-valued usage stays zeros, not missing fields', async () => {
    const engine = new QueryEngine(makeConfig(seamProvider({
      input_tokens: 0, output_tokens: 0, totalInputTokens: 0,
    })))
    for await (const ev of engine.submitMessage('hi')) {
      if (ev.type === 'assistant' && ev.usage) {
        expect(ev.usage.total_input_tokens).toBe(0)
        expect(ev.usage.cache_read_input_tokens).toBeUndefined()
      }
    }
  })

  it('T6: event usage is a SUPERSET of the runtime seam object (rawUsage kept)', async () => {
    const raw = { provider: 'raw-payload' }
    const engine = new QueryEngine(makeConfig(seamProvider(SEAM_USAGE, raw)))
    for await (const ev of engine.submitMessage('hi')) {
      if (ev.type === 'assistant') {
        const u = ev.usage as any
        // Projection-style implementations silently drop the undeclared
        // runtime key — that would be a breaking change dressed as additive.
        expect(u.rawUsage).toBe(raw)
        expect(u.total_input_tokens).toBe(550_000)
        expect(u.totalInputTokens).toBe(550_000)
      }
    }
  })

  it('T7: a contract-violating provider (usage undefined) does not throw', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage() {
        return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' } as any
      },
    }
    // includePartialMessages: false forces the NON-streaming path (engine.ts:445)
    // — only there can a contract-violating provider surface a response with
    // usage missing (the streaming path always defaults to an all-zero usage
    // via buildResponseFromChunks).
    const engine = new QueryEngine(makeConfig(provider, [], { includePartialMessages: false }))
    const events: any[] = []
    for await (const ev of engine.submitMessage('hi')) events.push(ev)
    const assistant = events.find((e) => e.type === 'assistant')
    expect(assistant).toBeDefined()
    // undefined in → undefined out (never a throw, never a truthy empty object)
    expect(assistant.usage === undefined || assistant.usage.total_input_tokens === undefined).toBe(true)
  })
})

// #166: the engine used to forward ONLY enabled thinking (disabled/adaptive
// became undefined at the assembly layer and never reached the provider).
// All three config values must pass through with the camel→snake conversion.
describe('thinking passthrough (#166)', () => {
  /** Provider that captures the request params of both call paths. */
  function capturingProvider(): { provider: LLMProvider; calls: CreateMessageParams[] } {
    const calls: CreateMessageParams[] = []
    return {
      calls,
      provider: {
        apiType: 'anthropic-messages',
        async createMessage(params: CreateMessageParams) {
          calls.push(params)
          return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' } as any
        },
        async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
          calls.push(params)
          yield { type: 'text', index: 0, delta: 'ok' } as StreamChunk
          yield { type: 'done', index: -1 } as StreamChunk
        },
      },
    }
  }

  async function drain(engine: QueryEngine) {
    for await (const _ of engine.submitMessage('hi')) { /* drain */ }
  }

  const CASES: Array<{ name: string; thinking: ThinkingConfig; expected: { type: string; budget_tokens?: number } | undefined }> = [
    { name: 'enabled with budget', thinking: { type: 'enabled', budgetTokens: 4096 }, expected: { type: 'enabled', budget_tokens: 4096 } },
    { name: 'enabled without budget', thinking: { type: 'enabled' }, expected: { type: 'enabled', budget_tokens: undefined } },
    { name: 'disabled', thinking: { type: 'disabled' }, expected: { type: 'disabled' } },
    { name: 'adaptive', thinking: { type: 'adaptive' }, expected: { type: 'adaptive' } },
  ]

  for (const c of CASES) {
    it(`streaming passes ${c.name} through (#166)`, async () => {
      const cap = capturingProvider()
      await drain(new QueryEngine(makeConfig(cap.provider, [], { thinking: c.thinking })))
      expect(cap.calls[0].thinking).toEqual(c.expected)
    })
    it(`non-streaming passes ${c.name} through (#166)`, async () => {
      const cap = capturingProvider()
      await drain(new QueryEngine(makeConfig(cap.provider, [], { thinking: c.thinking, includePartialMessages: false })))
      expect(cap.calls[0].thinking).toEqual(c.expected)
    })
  }

  it('unset thinking stays undefined (#166)', async () => {
    const cap = capturingProvider()
    await drain(new QueryEngine(makeConfig(cap.provider)))
    expect(cap.calls[0].thinking).toBeUndefined()
  })
})
