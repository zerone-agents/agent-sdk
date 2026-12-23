import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import type { AgentOptions, SDKMessage, ToolDefinition } from './types.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider } from './providers/types.js'

const originalTz = process.env.TZ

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

function captureProvider(
  responses: CreateMessageResponse[],
  requests: CapturedRequest[],
): LLMProvider {
  let index = 0
  return {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      requests.push({ system: params.system, messages: params.messages })
      const response = responses[index++]
      if (!response) throw new Error('unexpected provider call')
      return response
    },
  }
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
  customTools: ToolDefinition[] = [],
  resume = false,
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
    customTools,
    ...(resume ? { resume: sessionId } : {}),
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
      expect(requests[0]!.system).toContain("Today's date: 2026-12-12 (Asia/Shanghai, UTC+08:00)")
      expect(requests[1]!.system).toContain("Today's date: 2026-12-19 (Asia/Shanghai, UTC+08:00)")
      expect(requests[0]!.system.match(/<current_date>/g)).toHaveLength(1)
      expect(requests[1]!.system.match(/<current_date>/g)).toHaveLength(1)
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
      options(store, coordinator, 'midnight-session', [
        clockTool(() => vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))), // 00:01 Dec 13
      ]),
      captureProvider([
        toolUseResponse('tu-clock', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    try {
      await drain(agent, 'cross midnight')
      expect(requests).toHaveLength(2)
      expect(requests[0]!.system).toContain("Today's date: 2026-12-12 (Asia/Shanghai, UTC+08:00)")
      expect(requests[1]!.system).toContain("Today's date: 2026-12-13 (Asia/Shanghai, UTC+08:00)")
      expect(requests[0]!.system.match(/<current_date>/g)).toHaveLength(1)
      expect(requests[1]!.system.match(/<current_date>/g)).toHaveLength(1)
      expect(requests[1]!.system).not.toContain("Today's date: 2026-12-12")
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('<current_date>')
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
      expect(requests[0]!.system).toContain("Today's date: 2026-12-20 (Asia/Shanghai, UTC+08:00)")
      expect(requests[0]!.system).not.toContain("Today's date: 2026-12-19")
    } finally {
      await agent.close()
    }
  })

  it('uses a fresh date on resume and leaves old dated history untouched', async () => {
    vi.setSystemTime(new Date('2026-12-12T07:36:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const firstRequests: CapturedRequest[] = []
    const first = await makeAgent(
      options(store, coordinator, 'resume-date-session'),
      captureProvider([textResponse('noted 2026-12-12')], firstRequests),
    )
    try {
      await drain(first, 'remember this happened on 2026-12-12')
    } finally {
      await first.close()
    }

    vi.setSystemTime(new Date('2026-12-19T07:36:00Z'))
    const resumedRequests: CapturedRequest[] = []
    const resumed = await makeAgent(
      options(store, coordinator, 'resume-date-session', [], true),
      captureProvider([textResponse('done')], resumedRequests),
    )
    try {
      await drain(resumed, 'what day is today?')
      expect(resumedRequests[0]!.system).toContain("Today's date: 2026-12-19 (Asia/Shanghai, UTC+08:00)")
      expect(resumedRequests[0]!.system).not.toContain("Today's date: 2026-12-12")
      expect(JSON.stringify(resumedRequests[0]!.messages)).toContain('2026-12-12')
      expect(JSON.stringify(resumedRequests[0]!.messages)).not.toContain('<current_date>')
    } finally {
      await resumed.close()
    }
  })

  it('keeps same-day system prompts byte-identical across turns', async () => {
    vi.setSystemTime(new Date('2026-12-12T07:36:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'stable-date-session', [clockTool(() => {})]),
      captureProvider([
        toolUseResponse('tu-stable', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    try {
      await drain(agent, 'same day')
      expect(requests).toHaveLength(2)
      expect(requests[0]!.system).toBe(requests[1]!.system)
      expect(requests[1]!.system.match(/<current_date>/g)).toHaveLength(1)
    } finally {
      await agent.close()
    }
  })

  it('never injects the runtime date block into persisted history', async () => {
    vi.setSystemTime(new Date('2026-12-12T15:59:00Z'))
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: CapturedRequest[] = []
    const agent = await makeAgent(
      options(store, coordinator, 'isolation-session', [
        clockTool(() => vi.setSystemTime(new Date('2026-12-12T16:01:00Z'))),
      ]),
      captureProvider([
        toolUseResponse('tu-isolation', 'ClockTool'),
        textResponse('done'),
      ], requests),
    )

    try {
      await drain(agent, 'original user text')
      const history = await agent.getMessageHistory()
      expect(JSON.stringify(history)).toContain('original user text')
      expect(JSON.stringify(history)).not.toContain('<current_date>')
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('<current_date>')
    } finally {
      await agent.close()
    }
  })
})
