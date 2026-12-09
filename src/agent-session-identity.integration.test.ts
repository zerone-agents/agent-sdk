import { describe, expect, it } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import { WriteNotAuthorizedError } from './store/errors.js'
import { prepareChildOwnership } from './tools/spawn-subagent.js'
import type { AgentOptions, SDKMessage } from './types.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider, StreamChunk } from './providers/types.js'

type ParentReply = 'task' | 'multitask' | 'text'

function textResponse(text: string): CreateMessageResponse {
  return {
    content: [{ type: 'text', text }],
    stopReason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
  }
}

function scriptedProvider(replies: ParentReply[]): LLMProvider {
  let parentCall = 0
  const nextResponse = (params: CreateMessageParams): CreateMessageResponse => {
    if (params.system.includes('You are a spawned subagent')) return textResponse('child done')
    const reply = replies[parentCall++] ?? 'text'
    if (reply === 'text') return textResponse('parent done')
    const input = reply === 'task'
      ? { description: 'sub work', prompt: 'do sub work', subagent_type: 'General', subagent_name: 'shared-agent' }
      : { tasks: [{ description: 'sub work', prompt: 'do sub work', subagent_type: 'General', subagent_name: 'shared-agent' }] }
    return {
      content: [{
        type: 'tool_use',
        id: `tu-${parentCall}`,
        name: reply === 'task' ? 'Task' : 'MultiTask',
        input,
      }],
      stopReason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
    }
  }

  return {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      return nextResponse(params)
    },
    async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
      const response = nextResponse(params)
      let index = 0
      for (const block of response.content) {
        if (block.type === 'text') {
          yield { type: 'text', index, delta: block.text }
        } else if (block.type === 'tool_use') {
          yield { type: 'tool_use', index, id: block.id, name: block.name, input: JSON.stringify(block.input) }
        }
        index++
      }
      yield { type: 'usage', usage: response.usage }
      yield { type: 'done', index: -1, stopReason: response.stopReason }
    },
  }
}

function options(
  store: InMemorySessionStore,
  coordinator: WriteCoordinator,
  sessionId: string,
): AgentOptions {
  return {
    model: 'test-model',
    apiKey: 'test-key',
    agentId: 'shared-agent',
    sessionId,
    store,
    coordinator,
    enableFileRevert: false,
    mcpServers: {},
    includePartialMessages: false,
    subAgents: {
      'shared-agent': { description: 'Shared worker', prompt: 'Complete the task.' },
    },
  }
}

async function makeAgent(
  store: InMemorySessionStore,
  coordinator: WriteCoordinator,
  sessionId: string,
  replies: ParentReply[],
  resume = false,
): Promise<Agent> {
  const agent = new Agent({
    ...options(store, coordinator, sessionId),
    ...(resume ? { resume: sessionId } : {}),
  })
  await agent.getMessageHistory()
  ;(agent as unknown as { provider: LLMProvider }).provider = scriptedProvider(replies)
  return agent
}

async function drain(agent: Agent, prompt: string): Promise<SDKMessage[]> {
  const events: SDKMessage[] = []
  for await (const event of agent.query(prompt)) events.push(event)
  return events
}

function expectSpawnSucceeded(events: SDKMessage[]): void {
  const result = events.find((event) => event.type === 'tool_result')
  expect(result).toBeDefined()
  expect(
    (result as { result: { is_error?: boolean } }).result.is_error,
    JSON.stringify(result),
  ).toBe(false)
}

describe('real Agent session identity (issue #191)', () => {
  it('allows two sessions sharing one agentId to run Task against the same store', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const a = await makeAgent(store, coordinator, 'session-a', ['task', 'text'])
    const b = await makeAgent(store, coordinator, 'session-b', ['task', 'text'])
    try {
      expectSpawnSucceeded(await drain(a, 'a'))
      expectSpawnSucceeded(await drain(b, 'b'))
      expect(await store.loadSession('shared-agent')).toBeNull()
      expect(await store.listSessions({ parentSessionId: 'session-a' })).toHaveLength(1)
      expect(await store.listSessions({ parentSessionId: 'session-b' })).toHaveLength(1)
    } finally {
      await a.close()
      await b.close()
    }
  })

  it('allows two sessions sharing one agentId to run MultiTask against the same store', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const a = await makeAgent(store, coordinator, 'session-a', ['multitask', 'text'])
    const b = await makeAgent(store, coordinator, 'session-b', ['multitask', 'text'])
    try {
      expectSpawnSucceeded(await drain(a, 'a'))
      expectSpawnSucceeded(await drain(b, 'b'))
      expect(await store.loadSession('shared-agent')).toBeNull()
    } finally {
      await a.close()
      await b.close()
    }
  })

  it('supports repeated Task calls and close/reopen in one conversation', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = await makeAgent(store, coordinator, 'session-a', ['task', 'text', 'task', 'text'])
    try {
      expectSpawnSucceeded(await drain(agent, 'first'))
      expectSpawnSucceeded(await drain(agent, 'second'))
    } finally {
      await agent.close()
    }

    const resumed = await makeAgent(store, coordinator, 'session-a', ['task', 'text'], true)
    try {
      expectSpawnSucceeded(await drain(resumed, 'third'))
      expect(await store.listSessions({ parentSessionId: 'session-a' })).toHaveLength(3)
    } finally {
      await resumed.close()
    }
  })

  it('lets an older ordinary session delegate after a newer session used the same agentId', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const older = await makeAgent(store, coordinator, 'older-session', ['text'])
    await drain(older, 'ordinary')
    await older.close()

    const newer = await makeAgent(store, coordinator, 'newer-session', ['task', 'text'])
    try {
      expectSpawnSucceeded(await drain(newer, 'delegate'))
    } finally {
      await newer.close()
    }

    const resumedOlder = await makeAgent(store, coordinator, 'older-session', ['task', 'text'], true)
    try {
      expectSpawnSucceeded(await drain(resumedOlder, 'delegate'))
    } finally {
      await resumedOlder.close()
    }
  })

  it('preserves full ownership for a resumed non-root parent', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute('root', { kind: 'register', ownership: { rootSessionId: 'root' } })
    await coordinator.execute('owned-parent', {
      kind: 'register',
      ownership: { rootSessionId: 'root', parentSessionId: 'root', parentToolUseId: 'tu-parent' },
    })
    const parent = await makeAgent(store, coordinator, 'owned-parent', ['task', 'text'], true)
    try {
      expectSpawnSucceeded(await drain(parent, 'delegate'))
      const children = await store.listSessions({ parentSessionId: 'owned-parent' })
      expect(children).toHaveLength(1)
      const child = await store.loadSession(children[0]!.id)
      expect(child!.ownership).toEqual({
        rootSessionId: 'root',
        parentSessionId: 'owned-parent',
        parentToolUseId: 'tu-1',
      })
    } finally {
      await parent.close()
    }
  })

  it('keeps MultiTask working with fencing enabled', async () => {
    const auth = { ownerId: 'issue-191', epoch: 1 }
    const store = new InMemorySessionStore({ fencing: { initialAuth: auth } })
    const coordinator = new WriteCoordinator({ store, fencing: { identity: auth } })
    const agent = await makeAgent(store, coordinator, 'fenced-session', ['multitask', 'text'])
    try {
      expectSpawnSucceeded(await drain(agent, 'delegate'))
    } finally {
      await agent.close()
    }
  })

  it('cascade-deletes the real child and rejects delegation after root deletion', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = await makeAgent(store, coordinator, 'session-a', ['task', 'text'])
    expectSpawnSucceeded(await drain(agent, 'delegate'))
    const children = await store.listSessions({ parentSessionId: 'session-a' })
    expect(children).toHaveLength(1)
    await agent.close()

    await coordinator.execute('session-a', { kind: 'delete', cascadeOwned: true })
    expect(await store.loadSession(children[0]!.id)).toBeNull()

    await expect(prepareChildOwnership(
      { sessionId: 'session-a' },
      'tu-late',
      coordinator,
    )).rejects.toThrow(WriteNotAuthorizedError)
  })

  it('does not migrate or delete legacy agentId pseudo-session rows', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute('legacy-root', { kind: 'register', ownership: { rootSessionId: 'legacy-root' } })
    await coordinator.execute('shared-agent', {
      kind: 'register',
      ownership: { rootSessionId: 'legacy-root' },
    })
    await coordinator.execute('legacy-child', {
      kind: 'register',
      ownership: { rootSessionId: 'legacy-root', parentSessionId: 'shared-agent', parentToolUseId: 'legacy-tu' },
    })

    const agent = await makeAgent(store, coordinator, 'new-session', ['task', 'text'])
    try {
      expectSpawnSucceeded(await drain(agent, 'delegate'))
      expect((await store.loadSession('shared-agent'))!.ownership).toEqual({ rootSessionId: 'legacy-root' })
      expect((await store.loadSession('legacy-child'))!.ownership).toEqual({
        rootSessionId: 'legacy-root',
        parentSessionId: 'shared-agent',
        parentToolUseId: 'legacy-tu',
      })
    } finally {
      await agent.close()
    }
  })
})
