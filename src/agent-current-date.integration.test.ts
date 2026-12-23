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
      expect(requests[1]!.system.match(/<current_date>/g)).toHaveLength(1)
      expect(requests[1]!.system).not.toContain("Today's date: 2026-12-12")
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('<current_date>')
    } finally {
      await agent.close()
    }
  })
})
