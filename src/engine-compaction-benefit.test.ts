import { describe, expect, it } from 'vitest'
import { QueryEngine } from './engine.js'
import type { QueryEngineConfig, SDKMessage, ToolDefinition } from './types.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider, NormalizedMessageParam } from './providers/types.js'
import { SkillRegistry } from './skills/index.js'
import { createEmptyServices } from './tools/services.js'
import { estimateMessagesTokens } from './utils/tokens.js'

const LARGE_RESULT_CHARS = 45_000
const SUMMARY_SYSTEM_PREFIX = 'You are a conversation summarizer.'

function makeConfig(
  provider: LLMProvider,
  tool: ToolDefinition,
  overrides: Partial<QueryEngineConfig> = {},
): QueryEngineConfig {
  return {
    runtime: {
      provider,
      model: 'step3.7-flash',
      maxTokens: 100,
      cwd: process.cwd(),
      subprocessEnv: {},
      toolServices: createEmptyServices(),
      settingSources: [],
    },
    resolved: {
      definition: { description: 'test', prompt: 'Offline compaction test.' },
      tools: [tool],
      deferredTools: [],
      skills: [],
      services: createEmptyServices(),
      skillRegistry: new SkillRegistry(),
    },
    agentId: 'compaction-benefit-test',
    maxTurns: 6,
    canUseTool: async () => ({ behavior: 'allow' }),
    includePartialMessages: false,
    contextWindow: 500_000,
    autoCompactionProtectedQueries: 2,
    ...overrides,
  }
}

function response(
  content: CreateMessageResponse['content'],
  stopReason: string,
  inputTokens: number,
): CreateMessageResponse {
  return {
    content,
    stopReason,
    usage: {
      input_tokens: inputTokens,
      output_tokens: 5,
      totalInputTokens: inputTokens,
    },
  }
}

function makeProvider(toolTurns: number, largeCalls: number) {
  let summaries = 0
  let normalCalls = 0
  const inputTokens: number[] = []
  const provider: LLMProvider = {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      if (params.system.startsWith(SUMMARY_SYSTEM_PREFIX)) {
        summaries++
        return response([{ type: 'text', text: `Summary ${summaries}` }], 'end_turn', 10)
      }

      normalCalls++
      const input = estimateMessagesTokens(params.messages)
      inputTokens.push(input)
      if (normalCalls <= toolTurns) {
        const calls = Array.from({ length: normalCalls === 1 ? largeCalls : 1 }, (_, index) => ({
          type: 'tool_use' as const,
          id: `call-${normalCalls}-${index}`,
          name: 'Probe',
          input: { large: normalCalls === 1 },
        }))
        return response(
          [{ type: 'text', text: 'Continue.' }, ...calls],
          'tool_use',
          input,
        )
      }
      return response([{ type: 'text', text: 'Done.' }], 'end_turn', input)
    },
  }
  return { provider, inputTokens, summaries: () => summaries, normalCalls: () => normalCalls }
}

const probeTool: ToolDefinition = {
  name: 'Probe',
  description: 'Offline deterministic compaction probe.',
  inputSchema: { type: 'object', properties: { large: { type: 'boolean' } } },
  isReadOnly: () => true,
  async call(input) {
    return {
      type: 'tool_result',
      tool_use_id: '',
      content: input.large ? 'x'.repeat(LARGE_RESULT_CHARS) : 'Small tool result.',
    }
  },
}

function seedQueries(engine: QueryEngine, hugeHead = false): void {
  if (hugeHead) {
    engine.messages.push(
      { role: 'user', id: 'huge-user', content: 'h'.repeat(1_800_000) },
      { role: 'assistant', id: 'huge-assistant', content: 'old answer' },
    )
  }
  for (let index = 1; index <= 3; index++) {
    engine.messages.push(
      { role: 'user', id: `q${index}`, content: `Earlier question ${index}.` },
      { role: 'assistant', id: `a${index}`, content: `Earlier answer ${index}.` },
    )
  }
}

async function runScenario(
  toolProtectedQueries: number,
  toolTurns: number,
  largeCalls: number,
  hugeHead = false,
  explicitContextWindow = true,
) {
  const fixture = makeProvider(toolTurns, largeCalls)
  const engine = new QueryEngine(
    makeConfig(fixture.provider, probeTool, {
      autoCompactionToolProtectedQueries: toolProtectedQueries,
      contextWindow: explicitContextWindow ? 500_000 : undefined,
    }),
    hugeHead ? { lastInputTokens: 500_000 } : undefined,
  )
  seedQueries(engine, hugeHead)
  const events: SDKMessage[] = []
  for await (const event of engine.submitMessage('Current small task.')) events.push(event)
  return {
    engine,
    events,
    inputTokens: fixture.inputTokens,
    summaries: fixture.summaries(),
    normalCalls: fixture.normalCalls(),
    skipped: events.filter((event) => event.type === 'compact' && event.phase === 'end' && event.skipped),
    result: events.find((event) => event.type === 'result'),
  }
}

describe('auto-compaction benefit guard (issue #187)', () => {
  it('does not repeatedly summarize a protected tail that alone exceeds the threshold', async () => {
    const outcome = await runScenario(1, 4, 41)

    expect(outcome.normalCalls).toBe(5)
    expect(outcome.summaries).toBeLessThanOrEqual(1)
    expect(outcome.skipped.length).toBeGreaterThan(0)
    expect(outcome.result).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('uses the model default context window when no override is configured', async () => {
    const outcome = await runScenario(1, 4, 41, false, false)

    expect(outcome.normalCalls).toBe(5)
    expect(outcome.summaries).toBeLessThanOrEqual(1)
    expect(outcome.skipped.length).toBeGreaterThan(0)
    expect(outcome.result).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('keeps the 2/0 diagnostic control effective', async () => {
    const outcome = await runScenario(0, 4, 41)

    expect(outcome.normalCalls).toBe(5)
    expect(outcome.summaries).toBe(1)
    expect(outcome.skipped).toHaveLength(0)
    expect(outcome.result).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('allows a later beneficial compaction after real context growth', async () => {
    const outcome = await runScenario(0, 2, 41, true)

    expect(outcome.normalCalls).toBe(3)
    expect(outcome.summaries).toBe(2)
    expect(outcome.skipped).toHaveLength(0)
    expect(outcome.result).toMatchObject({ type: 'result', subtype: 'success' })
  })
})
