import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import type { AgentOptions, SDKMessage, ToolDefinition } from './types.js'
import type {
  CreateMessageParams,
  CreateMessageResponse,
  LLMProvider,
  StreamChunk,
} from './providers/types.js'

const originalTz = process.env.TZ
const GUIDANCE_SNIPPET = 'sole source of truth when interpreting relative dates'

beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai'
})

afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

interface CapturedRequest {
  system: string
  messages: unknown
}

function textResponse(text: string): CreateMessageResponse {
  return {
    content: [{ type: 'text', text }],
    stopReason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
  }
}

function toolUseResponse(id: string, name: string): CreateMessageResponse {
  return {
    content: [{ type: 'tool_use', id, name, input: {} }],
    stopReason: 'tool_use',
    usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
  }
}

async function* streamTextResponse(text: string): AsyncGenerator<StreamChunk> {
  yield { type: 'text', index: 0, delta: text }
  yield { type: 'usage', index: 1, usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 } }
  yield { type: 'done', index: -1 }
}

type MessageHandler = (
  params: CreateMessageParams,
  call: number,
) => CreateMessageResponse | Promise<CreateMessageResponse>

type StreamHandler = (
  params: CreateMessageParams,
  call: number,
) => AsyncGenerator<StreamChunk>

function makeProvider(
  requests: CapturedRequest[],
  handlers: { createMessage?: MessageHandler; createMessageStream?: StreamHandler },
): LLMProvider {
  let messageCalls = 0
  let streamCalls = 0
  return {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      const call = ++messageCalls
      requests.push({ system: params.system, messages: params.messages })
      if (!handlers.createMessage) throw new Error('unexpected createMessage')
      return await handlers.createMessage(params, call)
    },
    ...(handlers.createMessageStream
      ? {
          async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
            const call = ++streamCalls
            requests.push({ system: params.system, messages: params.messages })
            yield* handlers.createMessageStream!(params, call)
          },
        }
      : {}),
  }
}

function captureProvider(
  responses: CreateMessageResponse[],
  requests: CapturedRequest[],
): LLMProvider {
  let index = 0
  return makeProvider(requests, {
    createMessage: () => {
      const response = responses[index++]
      if (!response) throw new Error('unexpected provider call')
      return response
    },
  })
}

function retryableError(): Error & { status: number } {
  return Object.assign(new Error('temporary upstream failure'), { status: 503 })
}

function mockImmediateTimeouts() {
  return vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn: any) => {
    fn()
    return 0 as any
  })
}

function clockTool(onCall: () => void): ToolDefinition {
  return {
    name: 'ClockTool',
    description: 'Advance or inspect the test clock.',
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: () => true,
    async call(_input, context) {
      onCall()
      return {
        type: 'tool_result',
        tool_use_id: context.toolUseId ?? '',
        content: 'clock handled',
        is_error: false,
      }
    },
  }
}

function options(
  store: InMemorySessionStore,
  coordinator: WriteCoordinator,
  sessionId: string,
  overrides: Partial<AgentOptions> = {},
): AgentOptions {
  return {
    model: 'test-model',
    apiKey: 'test-key',
    sessionId,
    store,
    coordinator,
    enableFileRevert: false,
    mcpServers: {},
    includePartialMessages: false,
    ...overrides,
  }
}

async function makeAgent(opts: AgentOptions, provider: LLMProvider): Promise<Agent> {
  const agent = new Agent(opts)
  await agent.getMessageHistory()
  ;(agent as unknown as { provider: LLMProvider }).provider = provider
  return agent
}

async function drain(agent: Agent, prompt: string): Promise<SDKMessage[]> {
  const events: SDKMessage[] = []
  for await (const event of agent.query(prompt)) events.push(event)
  return events
}

function expectDateInEnvironment(system: string, expected: string): void {
  const envStart = system.indexOf('<environment>')
  const envEnd = system.indexOf('</environment>')
  const dateIndex = system.indexOf("Today's date:")
  const guidanceIndex = system.indexOf(GUIDANCE_SNIPPET)

  expect(system.match(/Today's date:/g)).toHaveLength(1)
  expect(system).toContain(`Today's date: ${expected}`)
  expect(system).not.toContain('<current_date>')
  expect(dateIndex).toBeGreaterThan(envStart)
  expect(dateIndex).toBeLessThan(envEnd)
  expect(guidanceIndex).toBeGreaterThan(dateIndex)
  expect(guidanceIndex).toBeLessThan(envEnd)
}

function snapshotMessages(messages: Array<{ role: string; content: unknown }>) {
  return messages.map((m) => ({ role: m.role, content: m.content }))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('runtime current date in provider requests (issue #194)', () => {
  it('refreshes the date for a new query on the same Agent', async () => {
    vi.setSystemTime(new Date('2026-12-12T07:36:00Z')) // 15:36 Asia/Shanghai
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'date-session'),
      captureProvider([textResponse('first'), textResponse('second')], requests),
    )

    try {
      await drain(agent, 'first')
      vi.setSystemTime(new Date('2026-12-19T07:36:00Z'))
      await drain(agent, 'second')

      expect(requests).toHaveLength(2)
      expectDateInEnvironment(requests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(requests[1]!.system, '2026-12-19 (Asia/Shanghai, UTC+08:00)')
      expect(requests[1]!.system).not.toContain("Today's date: 2026-12-12")
    } finally {
      await agent.close()
    }
  })

  it('refreshes after a tool call crosses local midnight in the same query', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z')) // 23:59 Asia/Shanghai
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'midnight-session', {
        customTools: [
          clockTool(() => vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))), // 00:01 Dec 13
        ],
      }),
      captureProvider([
        toolUseResponse('tu-clock', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    try {
      await drain(agent, 'cross midnight')
      expect(requests).toHaveLength(2)
      expectDateInEnvironment(requests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(requests[1]!.system, '2026-12-13 (Asia/Shanghai, UTC+08:00)')
      expect(requests[1]!.system).not.toContain("Today's date: 2026-12-12")
      expect(JSON.stringify(requests[1]!.messages)).not.toContain(GUIDANCE_SNIPPET)
    } finally {
      await agent.close()
    }
  })

  it('refreshes at send time after session-query compaction crosses midnight (streaming)', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z')) // 23:59 Asia/Shanghai
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'compact-session', {
        maxSessionQueries: 2,
        includePartialMessages: true,
      }),
      makeProvider(requests, {
        createMessageStream: (params) => {
          if (params.system.includes('You are a conversation summarizer')) {
            vi.setSystemTime(new Date('2026-12-12T16:01:00Z')) // 00:01 Dec 13
            return streamTextResponse('summary of earlier conversation')
          }
          return streamTextResponse('ok')
        },
      }),
    )

    try {
      await drain(agent, 'one')
      await drain(agent, 'two')
      await drain(agent, 'three')

      const mainRequests = requests.filter((r) => r.system.includes('<environment>'))
      expect(mainRequests).toHaveLength(3)
      expectDateInEnvironment(mainRequests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(mainRequests[2]!.system, '2026-12-13 (Asia/Shanghai, UTC+08:00)')
    } finally {
      await agent.close()
    }
  })

  it('refreshes at send time after session-query compaction crosses midnight (non-streaming)', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'compact-session-sync', {
        maxSessionQueries: 2,
      }),
      makeProvider(requests, {
        createMessage: (params) => {
          if (params.system.includes('You are a conversation summarizer')) {
            vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))
            return textResponse('summary of earlier conversation')
          }
          return textResponse('ok')
        },
      }),
    )

    try {
      await drain(agent, 'one')
      await drain(agent, 'two')
      await drain(agent, 'three')

      const mainRequests = requests.filter((r) => r.system.includes('<environment>'))
      expect(mainRequests).toHaveLength(3)
      expectDateInEnvironment(mainRequests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(mainRequests[2]!.system, '2026-12-13 (Asia/Shanghai, UTC+08:00)')
    } finally {
      await agent.close()
    }
  })

  it('refreshes at send time when a non-streaming request retry crosses midnight', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'retry-session'),
      makeProvider(requests, {
        createMessage: (_params, call) => {
          if (call === 1) {
            vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))
            throw retryableError()
          }
          return textResponse('ok')
        },
      }),
    )

    try {
      const timeoutSpy = mockImmediateTimeouts()
      try {
        await drain(agent, 'retry across midnight')
      } finally {
        timeoutSpy.mockRestore()
      }

      expect(requests).toHaveLength(2)
      expectDateInEnvironment(requests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(requests[1]!.system, '2026-12-13 (Asia/Shanghai, UTC+08:00)')
    } finally {
      await agent.close()
    }
  })

  it('refreshes at send time when a streaming request retry crosses midnight', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'stream-retry-session', {
        includePartialMessages: true,
      }),
      makeProvider(requests, {
        createMessageStream: (_params, call) => (async function* () {
          if (call === 1) {
            vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))
            throw retryableError()
          }
          yield* streamTextResponse('ok')
        })(),
      }),
    )

    try {
      const timeoutSpy = mockImmediateTimeouts()
      try {
        await drain(agent, 'stream retry across midnight')
      } finally {
        timeoutSpy.mockRestore()
      }

      expect(requests).toHaveLength(2)
      expectDateInEnvironment(requests[0]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
      expectDateInEnvironment(requests[1]!.system, '2026-12-13 (Asia/Shanghai, UTC+08:00)')
    } finally {
      await agent.close()
    }
  })

  it('uses the local date when UTC date is one day behind', async () => {
    vi.setSystemTime(new Date('2026-12-19T23:30:00Z')) // 07:30 Dec 20 Asia/Shanghai
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'utc-session'),
      captureProvider([textResponse('done')], requests),
    )

    try {
      await drain(agent, 'today?')
      expectDateInEnvironment(requests[0]!.system, '2026-12-20 (Asia/Shanghai, UTC+08:00)')
      expect(requests[0]!.system).not.toContain("Today's date: 2026-12-19")
    } finally {
      await agent.close()
    }
  })

  it('uses a fresh date on resume and leaves exact old dated history untouched', async () => {
    vi.setSystemTime(new Date('2026-12-12T07:36:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const firstRequests: CapturedRequest[] = []
    const first = await makeAgent(
      options(store, coordinator, 'resume-date-session'),
      captureProvider([textResponse('noted 2026-12-12')], firstRequests),
    )
    let beforePersisted: Array<{ role: string; content: unknown }> = []
    try {
      await drain(first, 'remember this happened on 2026-12-12')
      beforePersisted = snapshotMessages(await first.getMessageHistory())
    } finally {
      await first.close()
    }
    expect(beforePersisted).toHaveLength(2)
    expect(beforePersisted[0]!.role).toBe('user')
    expect(beforePersisted[1]!.role).toBe('assistant')
    expect(JSON.stringify(beforePersisted)).toContain('2026-12-12')

    vi.setSystemTime(new Date('2026-12-19T07:36:00Z'))
    const resumedRequests: CapturedRequest[] = []
    const resumed = await makeAgent(
      options(store, coordinator, 'resume-date-session', { resume: 'resume-date-session' }),
      captureProvider([textResponse('done')], resumedRequests),
    )
    try {
      await drain(resumed, 'what day is today?')
      const after = snapshotMessages(await resumed.getMessageHistory())
      expect(after.slice(0, beforePersisted.length)).toEqual(beforePersisted)
      expectDateInEnvironment(resumedRequests[0]!.system, '2026-12-19 (Asia/Shanghai, UTC+08:00)')
      expect(resumedRequests[0]!.system).not.toContain("Today's date: 2026-12-12")
      expect(JSON.stringify(resumedRequests[0]!.messages)).toContain('2026-12-12')
      expect(JSON.stringify(resumedRequests[0]!.messages)).not.toContain(GUIDANCE_SNIPPET)
    } finally {
      await resumed.close()
    }
  })

  it('keeps same-day system prompts byte-identical across turns while clock advances', async () => {
    vi.setSystemTime(new Date('2026-12-12T07:36:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'stable-date-session', {
        customTools: [
          clockTool(() => vi.setSystemTime(new Date('2026-12-12T08:00:00Z'))),
        ],
      }),
      captureProvider([
        toolUseResponse('tu-stable', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    try {
      await drain(agent, 'same day')
      expect(requests).toHaveLength(2)
      expect(requests[0]!.system).toBe(requests[1]!.system)
      expectDateInEnvironment(requests[1]!.system, '2026-12-12 (Asia/Shanghai, UTC+08:00)')
    } finally {
      await agent.close()
    }
  })

  it('never injects the runtime date lines into persisted history', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'isolation-session', {
        customTools: [
          clockTool(() => vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))),
        ],
      }),
      captureProvider([
        toolUseResponse('tu-isolation', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    await drain(agent, 'original user text')
    await agent.close()

    const state = await store.loadSession('isolation-session')
    expect(state).not.toBeNull()
    const persisted = await store.loadContext('isolation-session', state!.currentBranchId)
    expect(JSON.stringify(persisted)).toContain('original user text')
    expect(JSON.stringify(persisted)).not.toContain(GUIDANCE_SNIPPET)
    expect(JSON.stringify(state)).not.toContain(GUIDANCE_SNIPPET)
    expect(JSON.stringify(requests[1]!.messages)).not.toContain(GUIDANCE_SNIPPET)
  })
})
