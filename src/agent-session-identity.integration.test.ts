import { describe, expect, it } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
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
})
