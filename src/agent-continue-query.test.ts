import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { FileSessionStore } from './store/file-store.js'
import { WriteCoordinator } from './store/coordinator.js'
import { SessionConflictError, SessionNotFoundError, WriteNotAuthorizedError } from './store/errors.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider, StreamChunk } from './providers/types.js'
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

function makeMockProvider(
  onCreateMessage: (params: CreateMessageParams) => Promise<CreateMessageResponse>,
  onCreateStream?: (params: CreateMessageParams) => AsyncGenerator<StreamChunk>,
): LLMProvider {
  return {
    apiType: 'anthropic-messages',
    createMessage: onCreateMessage,
    createMessageStream: onCreateStream ?? ((params) => textStream(String(params.model))),
  }
}

async function seedSession(store: InMemorySessionStore, sessionId: string) {
  const coordinator = new WriteCoordinator({ store })
  await coordinator.execute(sessionId, {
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
  return coordinator
}

describe('Agent.continueQuery / QueryEngine.continueQuery (issue #203)', () => {
  it('continues existing history without appending a fake user message, emitting a user event, or persisting the reminder', async () => {
    const store = new InMemorySessionStore()
    const coordinator = await seedSession(store, 'sess-203')

    const capturedParams: CreateMessageParams[] = []
    const mockProvider = makeMockProvider(async (params) => {
      capturedParams.push(params)
      return {
        content: [{ type: 'text', text: 'resumed answer' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
      }
    })

    const userPromptSubmitHook = vi.fn(async () => ({}))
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
    ;(agent as unknown as { provider: LLMProvider }).provider = mockProvider

    // Seed an all-terminal todo list — continueQuery must NOT expire it.
    await coordinator.execute('sess-203', {
      kind: 'save-todos',
      todos: [{ content: 'done step', status: 'completed', priority: 'medium' }],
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
    expect(capturedParams).toHaveLength(1)
    expect(capturedParams[0].system).toContain(reminder)
    expect(JSON.stringify(capturedParams[0].messages)).not.toContain(reminder)
    expect(capturedParams[0].messages[0]).toMatchObject({ role: 'user', content: 'original task' })

    // 3. Durable store and agent history keep exactly 1 user message and no reminder.
    const history = await agent.getMessageHistory()
    expect(history.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(history)).not.toContain(reminder)

    const loadedHistory = await store.loadHistory('sess-203', 'b1')
    expect(loadedHistory.records.filter((r) => r.message.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(loadedHistory.records)).not.toContain(reminder)

    // 4. All-terminal todo list was preserved (not expired on continuation).
    const todos = await store.loadTodos('sess-203')
    expect(todos).toHaveLength(1)
    expect(todos?.[0].status).toBe('completed')

    // 5. messageLog did not gain a synthetic user entry.
    const log = agent.getMessageLog()
    expect(log.filter((m) => m.type === 'user')).toHaveLength(0)
    expect(log.filter((m) => m.type === 'assistant')).toHaveLength(1)
  })

  it('keeps max_tokens text-truncation recovery ephemeral during continueQuery', async () => {
    const store = new InMemorySessionStore()
    await seedSession(store, 'sess-203-max-tokens')

    let calls = 0
    const capturedParams: CreateMessageParams[] = []
    const mockProvider = makeMockProvider(async (params) => {
      capturedParams.push(params)
      calls += 1
      if (calls === 1) {
        return {
          content: [{ type: 'text', text: 'cut off part' }],
          stopReason: 'max_tokens',
          usage: { input_tokens: 10, output_tokens: 20, totalInputTokens: 10 },
        }
      }
      return {
        content: [{ type: 'text', text: 'finished part' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 15, output_tokens: 10, totalInputTokens: 15 },
      }
    })

    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      resume: 'sess-203-max-tokens',
      cwd: '/tmp/agent-203-max-tokens',
      settingSources: [],
      mcpServers: {},
    })
    ;(agent as unknown as { provider: LLMProvider }).provider = mockProvider

    const events: SDKMessage[] = []
    for await (const ev of agent.continueQuery({ reminder: 'resume truncated' })) {
      events.push(ev)
    }

    expect(calls).toBe(2)
    expect(events.some((e) => e.type === 'user')).toBe(false)
    expect(events.find((e) => e.type === 'result')).toMatchObject({ type: 'result', subtype: 'success' })

    // Second provider call receives the ephemeral recovery prompt transiently.
    expect(JSON.stringify(capturedParams[1].messages)).toContain('Please continue from where you left off.')

    // Neither engine history nor durable store records the synthetic recovery user message.
    const history = await agent.getMessageHistory()
    expect(history.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(history)).not.toContain('Please continue from where you left off.')

    const loadedHistory = await store.loadHistory('sess-203-max-tokens', 'b1')
    expect(loadedHistory.records.filter((r) => r.message.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(loadedHistory.records)).not.toContain('Please continue from where you left off.')
  })

  it('rejects continueQuery with SessionConflictError before calling provider when another writer advances revision', async () => {
    const store = new InMemorySessionStore()
    const coordinator = await seedSession(store, 'sess-203-conflict')

    const providerCall = vi.fn(async (): Promise<CreateMessageResponse> => ({
      content: [{ type: 'text', text: 'stale answer' }],
      stopReason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
    }))
    const mockProvider = makeMockProvider(providerCall)

    const agentA = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      resume: 'sess-203-conflict',
      cwd: '/tmp/agent-203-conflict',
      settingSources: [],
      mcpServers: {},
    })
    ;(agentA as unknown as { provider: LLMProvider }).provider = mockProvider

    // Load agentA at the initial revision.
    await agentA.getMessageHistory()

    // Writer B commits a newer user instruction advancing the store revision.
    const current = await store.loadSession('sess-203-conflict')
    await coordinator.execute('sess-203-conflict', {
      kind: 'checkpoint',
      expectedRevision: current!.revision,
      changeSet: {
        kind: 'checkpoint',
        branchId: 'b1',
        metadataPatch: {},
        newRecords: [
          {
            recordId: 'r3',
            actor: { kind: 'main' },
            message: { id: 'u2', role: 'user', content: 'newer instruction from B' },
          },
        ],
      },
    })

    const events: SDKMessage[] = []
    await expect(async () => {
      for await (const ev of agentA.continueQuery({ reminder: 'stale resume' })) {
        events.push(ev)
      }
    }).rejects.toBeInstanceOf(SessionConflictError)

    expect(providerCall).not.toHaveBeenCalled()
    expect(events).toHaveLength(0)
  })

  it('respects pre-aborted overrides.abortSignal with zero provider calls', async () => {
    const providerCall = vi.fn(async () => {
      throw new Error('provider should not be called when already aborted')
    })
    const streamCall = vi.fn(() => {
      throw new Error('stream provider should not be called when already aborted')
    })
    const mockProvider = makeMockProvider(providerCall, streamCall)

    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      cwd: '/tmp/agent-203-abort',
      settingSources: [],
      mcpServers: {},
    })
    ;(agent as unknown as { provider: LLMProvider }).provider = mockProvider

    const controller = new AbortController()
    controller.abort()

    const events: SDKMessage[] = []
    for await (const ev of agent.continueQuery({
      reminder: 'resume',
      overrides: { abortSignal: controller.signal },
    })) {
      events.push(ev)
    }

    expect(providerCall).not.toHaveBeenCalled()
    expect(streamCall).not.toHaveBeenCalled()
    expect(events.some((e) => e.type === 'user')).toBe(false)
    const result = events.find((e) => e.type === 'result')
    expect(result).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    })
  })

  it('rejects continueQuery on same-revision fencing handover with zero provider/tool calls and zero success events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-203-fencing-'))
    try {
      const authA = { ownerId: 'owner-A', epoch: 1 }
      const authB = { ownerId: 'owner-B', epoch: 2 }
      const storeA = new FileSessionStore({ dir, fencing: { initialAuth: authA } })
      const coordA = new WriteCoordinator({
        store: storeA,
        fencing: { identity: authA },
      })
      await coordA.execute('sess-203-fence', {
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
          ],
        },
      })

      const providerCall = vi.fn(async (): Promise<CreateMessageResponse> => ({
        content: [{ type: 'text', text: 'should never run' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
      }))
      const mockProvider = makeMockProvider(providerCall)

      const agentA = new Agent({
        model: 'test-model',
        apiKey: 'unused-test-key',
        store: storeA,
        coordinator: coordA,
        resume: 'sess-203-fence',
        cwd: dir,
        settingSources: [],
        mcpServers: {},
      })
      ;(agentA as unknown as { provider: LLMProvider }).provider = mockProvider
      await agentA.getMessageHistory()

      // Hand authorization over from A to B while keeping revision unchanged at 1.
      await storeA.refreshAuthorization(authB)

      const events: SDKMessage[] = []
      await expect(async () => {
        for await (const ev of agentA.continueQuery({ reminder: 'stale owner resume' })) {
          events.push(ev)
        }
      }).rejects.toBeInstanceOf(WriteNotAuthorizedError)

      expect(providerCall).not.toHaveBeenCalled()
      expect(events).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('re-checks revision after register completes so concurrent write during register blocks provider dispatch', async () => {
    const store = new InMemorySessionStore()
    const coordinatorB = await seedSession(store, 'sess-203-register-race')

    let releaseFirstPersist!: () => void
    let firstPersistEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      firstPersistEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseFirstPersist = resolve
    })
    let pausedOnce = false
    const coordinatorA = new WriteCoordinator({
      store,
      journal: {
        async persist() {
          if (!pausedOnce) {
            pausedOnce = true
            firstPersistEntered()
            await gate
          }
        },
        async release() {},
      },
    })

    const providerCall = vi.fn(async (): Promise<CreateMessageResponse> => ({
      content: [{ type: 'text', text: 'stale answer' }],
      stopReason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
    }))
    const mockProvider = makeMockProvider(providerCall)

    const agentA = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      coordinator: coordinatorA,
      resume: 'sess-203-register-race',
      cwd: '/tmp/agent-203-register-race',
      settingSources: [],
      mcpServers: {},
    })
    ;(agentA as unknown as { provider: LLMProvider }).provider = mockProvider
    await agentA.getMessageHistory()

    const events: SDKMessage[] = []
    const runPromise = (async () => {
      for await (const ev of agentA.continueQuery({ reminder: 'race resume' })) {
        events.push(ev)
      }
    })()

    // Pause A inside register's journal.persist, let B advance revision, then release A.
    await entered
    const beforeB = await store.loadSession('sess-203-register-race')
    await coordinatorB.execute('sess-203-register-race', {
      kind: 'checkpoint',
      expectedRevision: beforeB!.revision,
      changeSet: {
        kind: 'checkpoint',
        branchId: 'b1',
        metadataPatch: {},
        newRecords: [
          {
            recordId: 'r3',
            actor: { kind: 'main' },
            message: { id: 'u2', role: 'user', content: 'newer instruction during register' },
          },
        ],
      },
    })
    releaseFirstPersist()

    await expect(runPromise).rejects.toBeInstanceOf(SessionConflictError)
    expect(providerCall).not.toHaveBeenCalled()
    expect(events).toHaveLength(0)
  })

  it('does not let a finished call abortSignal cancel a subsequent query on the same Agent', async () => {
    let calls = 0
    const mockProvider = makeMockProvider(async () => {
      calls += 1
      return {
        content: [{ type: 'text', text: `reply-${calls}` }],
        stopReason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
      }
    })

    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      cwd: '/tmp/agent-203-abort-isolation',
      settingSources: [],
      mcpServers: {},
    })
    ;(agent as unknown as { provider: LLMProvider }).provider = mockProvider

    const ctrlA = new AbortController()
    const ctrlB = new AbortController()

    const eventsA: SDKMessage[] = []
    for await (const ev of agent.continueQuery({ overrides: { abortSignal: ctrlA.signal } })) {
      eventsA.push(ev)
    }
    expect(eventsA.find((e) => e.type === 'result')).toMatchObject({ type: 'result', subtype: 'success' })

    const eventsB: SDKMessage[] = []
    for await (const ev of agent.continueQuery({ overrides: { abortSignal: ctrlB.signal } })) {
      if (ev.type === 'system' && ev.subtype === 'init') {
        ctrlA.abort()
      }
      eventsB.push(ev)
    }

    expect(ctrlB.signal.aborted).toBe(false)
    expect(calls).toBe(2)
    expect(eventsB.find((e) => e.type === 'result')).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('rejects continueQuery on persistent store for missing/deleted sessionId with zero provider calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-203-missing-'))
    try {
      const store = new FileSessionStore({ dir })
      const coordinator = new WriteCoordinator({ store })
      const providerCall = vi.fn(async (): Promise<CreateMessageResponse> => ({
        content: [{ type: 'text', text: 'should never run' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
      }))
      const agent = new Agent({
        model: 'test-model',
        apiKey: 'unused-test-key',
        store,
        coordinator,
        sessionId: 'missing-or-deleted-id',
        cwd: dir,
        settingSources: [],
        mcpServers: {},
      })
      ;(agent as unknown as { provider: LLMProvider }).provider = makeMockProvider(providerCall)

      const events: SDKMessage[] = []
      await expect(async () => {
        for await (const ev of agent.continueQuery({ reminder: 'should reject' })) {
          events.push(ev)
        }
      }).rejects.toBeInstanceOf(SessionNotFoundError)

      expect(providerCall).not.toHaveBeenCalled()
      expect(events).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('removes external abortSignal listener when pre-dispatch validation fails', async () => {
    const store = new InMemorySessionStore()
    await seedSession(store, 'sess-203-listener-leak')

    const providerCall = vi.fn(async (): Promise<CreateMessageResponse> => ({
      content: [{ type: 'text', text: 'should never run' }],
      stopReason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, totalInputTokens: 10 },
    }))
    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      resume: 'sess-203-listener-leak',
      cwd: '/tmp/agent-203-listener-leak',
      settingSources: [],
      mcpServers: {},
    })
    ;(agent as unknown as { provider: LLMProvider }).provider = makeMockProvider(providerCall)

    // Advance revision externally so continueQuery fails before dispatch.
    const coordinator = new WriteCoordinator({ store })
    const current = await store.loadSession('sess-203-listener-leak')
    await coordinator.execute('sess-203-listener-leak', {
      kind: 'checkpoint',
      expectedRevision: current!.revision,
      changeSet: {
        kind: 'checkpoint',
        branchId: 'b1',
        metadataPatch: {},
        newRecords: [
          {
            recordId: 'r-next',
            actor: { kind: 'main' },
            message: { id: 'u-next', role: 'user', content: 'conflict' },
          },
        ],
      },
    })

    const sharedController = new AbortController()
    const rejectedSignalCtrl = new AbortController()
    for (let i = 0; i < 3; i += 1) {
      await expect(async () => {
        for await (const _ev of agent.continueQuery({
          overrides: {
            abortController: sharedController,
            abortSignal: rejectedSignalCtrl.signal,
          },
        })) {
          // should reject before yielding
        }
      }).rejects.toBeInstanceOf(SessionConflictError)
    }

    // Aborting the rejected call's signal must NOT abort the shared controller.
    rejectedSignalCtrl.abort()
    expect(sharedController.signal.aborted).toBe(false)
    expect(providerCall).not.toHaveBeenCalled()
  })
})
