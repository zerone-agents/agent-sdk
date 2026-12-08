import { describe, expect, it } from 'vitest'
import { QueryEngine } from './engine.js'
import type { QueryEngineConfig } from './types.js'
import type { CreateMessageResponse, LLMProvider, StreamChunk } from './providers/types.js'
import { SkillRegistry } from './skills/index.js'
import { createEmptyServices } from './tools/services.js'

function makeConfig(provider: LLMProvider): QueryEngineConfig {
  return {
    runtime: {
      provider,
      model: 'test-model',
      maxTokens: 100,
      cwd: process.cwd(),
      subprocessEnv: {},
      toolServices: createEmptyServices(),
      settingSources: [],
    },
    resolved: {
      definition: { description: 'test', prompt: 'test' },
      tools: [],
      deferredTools: [],
      skills: [],
      services: createEmptyServices(),
      skillRegistry: new SkillRegistry(),
    },
    agentId: 'compact-capture-test',
    maxTurns: 4,
    canUseTool: async () => ({ behavior: 'allow' }),
    includePartialMessages: true,
  }
}

function summaryProvider(summary: string): LLMProvider {
  return {
    apiType: 'anthropic-messages',
    async createMessage(): Promise<CreateMessageResponse> {
      return {
        content: [{ type: 'text', text: summary }],
        stopReason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
      }
    },
  }
}

function seedFourMessages(engine: QueryEngine): void {
  engine.messages.push(
    { role: 'user', id: 'q1', content: 'query one' },
    { role: 'assistant', id: 'a1', content: 'answer one' },
    { role: 'user', id: 'q2', content: 'query two' },
    { role: 'assistant', id: 'a2', content: 'answer two' },
  )
}

describe('compact capture uses successful results (issue #188)', () => {
  it('captures every successful same-length compaction', async () => {
    let summaries = 0
    const provider = summaryProvider(`Summary ${++summaries}`)
    const engine = new QueryEngine(makeConfig(provider))
    seedFourMessages(engine)

    for await (const _ of engine.compactStream(1, 1)) { /* drain */ }
    for await (const _ of engine.compactStream(1, 1)) { /* drain */ }

    const captures = engine.consumePreCompactCaptures()
    expect(captures).toHaveLength(2)
    expect(captures[0]?.some((message) => message.id === 'q1')).toBe(true)
    expect(captures[1]?.some((message) => message.id === 'q1')).toBe(false)
  })

  it('does not capture a no-op compaction', async () => {
    const engine = new QueryEngine(makeConfig(summaryProvider('unused')))
    seedFourMessages(engine)

    for await (const _ of engine.compactStream(10, 10)) { /* drain */ }

    expect(engine.consumePreCompactCaptures()).toHaveLength(0)
  })

  it('does not capture a failed compaction', async () => {
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('summary failed')
      },
    }
    const engine = new QueryEngine(makeConfig(provider))
    seedFourMessages(engine)

    for await (const _ of engine.compactStream(1, 1)) { /* drain */ }

    expect(engine.consumePreCompactCaptures()).toHaveLength(0)
  })

  it('does not capture a failed prompt-too-long recovery compaction', async () => {
    let streamCalls = 0
    const provider: LLMProvider = {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('summary failed')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        streamCalls++
        if (streamCalls === 1) {
          throw { status: 400, error: { error: { message: 'prompt is too long' } } }
        }
        yield { type: 'text', index: 0, delta: 'done' }
        yield { type: 'done', index: -1 }
      },
    }
    const engine = new QueryEngine(makeConfig(provider))
    seedFourMessages(engine)

    for await (const _ of engine.submitMessage('hi')) { /* drain */ }

    expect(engine.consumePreCompactCaptures()).toHaveLength(0)
  })
})
