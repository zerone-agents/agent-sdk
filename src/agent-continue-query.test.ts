import { describe, expect, it, vi } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import type { CreateMessageParams, LLMProvider, StreamChunk } from './providers/types.js'
import type { SDKMessage } from './types.js'

function textStream(text: string): AsyncGenerator<StreamChunk> {
  return (async function* () {
    yield { type: 'text', index: 0, delta: text }
    yield {
      type: 'usage',
      index: 0,
      usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
    }
    yield { type: 'done', index: 0 }
  })()
}

describe('Agent.continueQuery / QueryEngine.continueQuery (issue #203)', () => {
  it('continues existing history without appending a fake user message, emitting a user event, or persisting the reminder', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute('sess-203', {
      kind: 'checkpoint',
      expectedRevision: null,
      changeSet: {
        kind: 'checkpoint',
        branchId: 'b1',
        metadataPatch: {},
        newRecords: [
          {
            recordId: 'r1',
            actor: { kind: 'main' },
            message: { id: 'u1', role: 'user', content: 'original task' },
          },
          {
            recordId: 'r2',
            actor: { kind: 'main' },
            message: {
              id: 'a1',
              role: 'assistant',
              content: [{ type: 'text', text: 'partial progress' }],
            },
          },
        ],
      },
    })

    const capturedParams: CreateMessageParams[] = []
    const mockProvider: LLMProvider = {
      name: 'mock',
      async createMessage(params: CreateMessageParams) {
        capturedParams.push(params)
        return {
          id: 'msg-resumed',
          model: params.model,
          content: [{ type: 'text', text: 'resumed answer' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        }
      },
      createMessageStream(params: CreateMessageParams) {
        capturedParams.push(params)
        return textStream('resumed answer')
      },
    }

    const userPromptSubmitHook = vi.fn(() => ({}))
    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      resume: 'sess-203',
      cwd: '/tmp/agent-203-test',
      settingSources: [],
      mcpServers: {},
      hooks: {
        UserPromptSubmit: [{ hooks: [userPromptSubmitHook] }],
      },
    })
    ;(agent as any).provider = mockProvider

    // Seed an all-terminal todo list — continueQuery must NOT expire it.
    await coordinator.execute('sess-203', {
      kind: 'save-todos',
      todos: [{ id: 't1', content: 'done step', status: 'completed', priority: 'medium' }],
    })

    const reminder = 'INTERNAL_RESUME_REMINDER: continue interrupted task'
    const events: SDKMessage[] = []
    for await (const ev of agent.continueQuery({ reminder })) {
      events.push(ev)
    }

    // 1. Zero user events emitted and UserPromptSubmit hook skipped.
    expect(events.some((e) => e.type === 'user')).toBe(false)
    const resultEvent = events.find((e) => e.type === 'result')
    expect(resultEvent).toMatchObject({ type: 'result', subtype: 'success' })
    expect(userPromptSubmitHook).not.toHaveBeenCalled()

    // 2. Reminder reached provider system prompt, NOT user messages.
    // Note: engine ephemerally appends a todo `<system-reminder>` to apiMessages
    // when todos exist; verify our continuation reminder itself is never in messages.
    expect(capturedParams).toHaveLength(1)
    expect(capturedParams[0].system).toContain(reminder)
    expect(JSON.stringify(capturedParams[0].messages)).not.toContain(reminder)
    expect(capturedParams[0].messages[0]).toMatchObject({ role: 'user', content: 'original task' })

    // 3. Durable store and agent history keep exactly 1 user message and no reminder.
    const history = await agent.getMessageHistory()
    const historyUserMessages = history.filter((m) => m.role === 'user')
    expect(historyUserMessages).toHaveLength(1)
    expect(JSON.stringify(history)).not.toContain(reminder)

    const loadedHistory = await store.loadHistory('sess-203', 'b1')
    const storedUsers = loadedHistory.records.filter((r) => r.message.role === 'user')
    expect(storedUsers).toHaveLength(1)
    expect(JSON.stringify(loadedHistory.records)).not.toContain(reminder)

    // 4. All-terminal todo list was preserved (not expired on continuation).
    const todos = await store.loadTodos('sess-203')
    expect(todos).toHaveLength(1)
    expect(todos?.[0].status).toBe('completed')

    // 5. messageLog did not gain a synthetic user entry.
    const log = (agent as any).messageLog as Array<{ type: string }>
    expect(log.filter((m) => m.type === 'user')).toHaveLength(0)
    expect(log.filter((m) => m.type === 'assistant')).toHaveLength(1)
  })

  it('respects abortSignal during continueQuery', async () => {
    const mockProvider: LLMProvider = {
      name: 'mock',
      async createMessage() {
        throw new Error('unexpected non-streaming call')
      },
      createMessageStream() {
        throw new Error('provider should not be called when already aborted')
      },
    }

    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      cwd: '/tmp/agent-203-abort',
      settingSources: [],
      mcpServers: {},
    })
    ;(agent as any).provider = mockProvider

    const controller = new AbortController()
    controller.abort()

    const events: SDKMessage[] = []
    for await (const ev of agent.continueQuery({
      reminder: 'resume',
      overrides: { abortController: controller },
    })) {
      events.push(ev)
    }

    expect(events.some((e) => e.type === 'user')).toBe(false)
    const result = events.find((e) => e.type === 'result')
    expect(result).toBeDefined()
    expect((result as any).subtype).toBe('error_during_execution')
    expect((result as any).is_error).toBe(true)
  })
})
