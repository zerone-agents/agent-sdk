import { describe, expect, it } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import { WriteNotAuthorizedError } from './store/errors.js'
import type { SDKUserMessage } from './types.js'
import type {
  CreateMessageResponse,
  LLMProvider,
  NormalizedMessageParam,
  StreamChunk,
} from './providers/types.js'

function textProvider(onRequest?: (messages: NormalizedMessageParam[]) => void): LLMProvider {
  return {
    apiType: 'anthropic-messages',
    async createMessage(): Promise<CreateMessageResponse> {
      throw new Error('not used')
    },
    async *createMessageStream(params): AsyncGenerator<StreamChunk> {
      onRequest?.(params.messages)
      yield { type: 'text', index: 0, delta: 'done' }
      yield { type: 'done', index: -1 }
    },
  }
}

function makeAgent(
  store: InMemorySessionStore,
  coordinator: WriteCoordinator,
  sessionId: string,
  extra: Record<string, unknown> = {},
): Agent {
  return new Agent({
    model: 'test-model',
    apiKey: 'test-key',
    apiType: 'anthropic-messages',
    includePartialMessages: true,
    store,
    coordinator,
    sessionId,
    enableFileRevert: false,
    mcpServers: {},
    ...extra,
  })
}

function textOf(message: NormalizedMessageParam): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
}

describe('durable accepted input (issue #195)', () => {
  it('checkpoints the accepted user message before the provider call and exposes its receipt', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const sessionId = 'durable-before-provider'
    let contextAtProviderCall: NormalizedMessageParam[] | null = null

    const agent = makeAgent(store, coordinator, sessionId, {
      snapshotEngine: { track: async () => 'before-hash' },
    })
    ;(agent as any).provider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        const state = await store.loadSession(sessionId)
        contextAtProviderCall = state
          ? await store.loadContext(sessionId, state.currentBranchId)
          : null
        yield { type: 'text', index: 0, delta: 'done' }
        yield { type: 'done', index: -1 }
      },
    }

    const events: any[] = []
    for await (const event of agent.query('remember this input')) events.push(event)

    const userEvent = events.find((event) => event.type === 'user') as SDKUserMessage & {
      persisted?: boolean
      operationId?: string
      revision?: number
    }
    expect(userEvent).toBeDefined()
    expect(contextAtProviderCall).not.toBeNull()
    expect(contextAtProviderCall!.filter((message) => message.role === 'user').map(textOf))
      .toEqual(['remember this input'])
    expect(contextAtProviderCall![0]._snapshot).toEqual({ beforeHash: 'before-hash' })
    expect(userEvent.persisted).toBe(true)
    expect(userEvent.operationId).toBeTruthy()
    expect(userEvent.revision).toBe(1)
    const receipt = await coordinator.query(sessionId, userEvent.operationId!)
    expect(receipt?.kind).toBe('checkpoint')

    const state = await store.loadSession(sessionId)
    const context = await store.loadContext(sessionId, state!.currentBranchId)
    expect(context.map(textOf)).toEqual(['remember this input', 'done'])
  })

  it('keeps the accepted input after a fenced final checkpoint and resumes it exactly once', async () => {
    const sessionId = 'durable-fenced-session'
    const authA = { ownerId: 'executor-a', epoch: 1 }
    const authB = { ownerId: 'executor-b', epoch: 2 }
    const store = new InMemorySessionStore({ fencing: { initialAuth: authA } })
    const coordinatorA = new WriteCoordinator({ store, fencing: { identity: authA } })

    let expired = false
    const agent = makeAgent(store, coordinatorA, sessionId)
    ;(agent as any).provider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (!expired) {
          expired = true
          yield { type: 'text', index: 0, delta: 'partial output' }
          store.expireAuthorization()
          throw new Error('connection lost after lease expiry')
        }
        yield { type: 'text', index: 0, delta: 'continued' }
        yield { type: 'done', index: -1 }
      },
    }

    await expect((async () => {
      for await (const _event of agent.query('long running task')) {
        // drain until the fenced final checkpoint rejects
      }
    })()).rejects.toThrow(WriteNotAuthorizedError)

    const persisted = await store.loadSession(sessionId)
    expect(persisted).not.toBeNull()
    const persistedContext = await store.loadContext(sessionId, persisted!.currentBranchId)
    expect(persistedContext.map((message) => [message.role, textOf(message)])).toEqual([
      ['user', 'long running task'],
    ])

    store.refreshAuthorization(authB)
    const coordinatorB = new WriteCoordinator({ store, fencing: { identity: authB } })
    const resumed = makeAgent(store, coordinatorB, sessionId, { resume: sessionId })
    const resumedRequests: NormalizedMessageParam[][] = []
    ;(resumed as any).provider = textProvider((messages) => resumedRequests.push(messages))

    for await (const _event of resumed.query('continue')) {
      // drain resumed query
    }

    expect(resumedRequests).toHaveLength(1)
    expect(JSON.stringify(resumedRequests[0]).match(/long running task/g)).toHaveLength(1)
    expect(JSON.stringify(resumedRequests[0]).match(/continue/g)).toHaveLength(1)

    const finalState = await store.loadSession(sessionId)
    const finalContext = await store.loadContext(sessionId, finalState!.currentBranchId)
    expect(finalContext.map((message) => [message.role, textOf(message)])).toEqual([
      ['user', 'long running task'],
      ['user', 'continue'],
      ['assistant', 'done'],
    ])
  })
})
