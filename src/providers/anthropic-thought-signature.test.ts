import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider } from './openai.js'
import type { CreateMessageParams, NormalizedMessageParam } from './types.js'

/**
 * issue #178 review: thought_signature is OpenAI/Gemini metadata. If a
 * session crosses providers, the Anthropic adapter must strip it at the
 * outbound boundary instead of forwarding an unknown tool_use field.
 */

let mockCreateImpl: unknown
let capturedParams: unknown

vi.mock('@anthropic-ai/sdk', () => {
  const MockAnthropic = function (this: { messages: { create: (params: unknown) => unknown } }) {
    this.messages = {
      create: (params: unknown) => {
        capturedParams = params
        return mockCreateImpl
      },
    }
  }
  return { default: MockAnthropic }
})

const SIGNATURE = 'offline-tool-signature-fixture'
const SIGNED_TOOL_CALLS = [{
  id: 'fixture-first',
  type: 'function',
  function: { name: 'first_tool', arguments: '{"value":1}' },
  extra_content: { google: { thought_signature: SIGNATURE } },
}]

function makeParams(messages: NormalizedMessageParam[]): CreateMessageParams {
  return {
    model: 'claude-test',
    maxTokens: 1024,
    system: 'Reply briefly.',
    messages,
  }
}

async function openAIHistory(): Promise<NormalizedMessageParam[]> {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    id: 'chatcmpl-first',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: SIGNED_TOOL_CALLS },
      finish_reason: 'tool_calls',
    }],
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })))

  const openai = new OpenAIProvider({ apiKey: 'k' })
  const first = await openai.createMessage({
    model: 'gemini-test',
    maxTokens: 1024,
    system: 'Reply briefly.',
    messages: [{ role: 'user', content: 'Use the tool.' }],
  })

  return [
    { role: 'assistant', content: first.content },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'fixture-first', content: 'done' }],
    },
  ]
}

function capturedAssistantToolUse(): Record<string, unknown> {
  const messages = (capturedParams as {
    messages: Array<{ role: string; content: unknown }>
  }).messages
  const assistant = messages.find((message) => message.role === 'assistant')
  const content = assistant!.content as Array<Record<string, unknown>>
  return content.find((block) => block.type === 'tool_use')!
}

function capturedAssistantMessage(): Record<string, unknown> {
  const messages = (capturedParams as {
    messages: Array<{ role: string; content: unknown }>
  }).messages
  return messages.find((message) => message.role === 'assistant')!
}

function messageSignatureHistory(): NormalizedMessageParam[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'First answer.' }],
      thought_signature: SIGNATURE,
    },
    { role: 'user', content: 'Follow-up question.' },
  ]
}

afterEach(() => vi.unstubAllGlobals())

describe('AnthropicProvider strips OpenAI/Gemini thought signatures (issue #178)', () => {
  it('does not forward thought_signature in non-streaming cross-provider history', async () => {
    const history = await openAIHistory()
    mockCreateImpl = Promise.resolve({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {},
    })
    const { AnthropicProvider } = await import('./anthropic.js')
    const provider = new AnthropicProvider({ apiKey: 'test' })

    await provider.createMessage(makeParams(history))

    expect(capturedAssistantToolUse()).toMatchObject({
      type: 'tool_use',
      id: 'fixture-first',
      name: 'first_tool',
      input: { value: 1 },
    })
    expect(capturedAssistantToolUse()).not.toHaveProperty('thought_signature')
    // Stripping is an outbound boundary operation; normalized history stays intact.
    expect(history[0].content).toEqual([
      expect.objectContaining({ thought_signature: SIGNATURE }),
    ])
  })

  it('does not forward thought_signature in streaming cross-provider history', async () => {
    const history = await openAIHistory()
    mockCreateImpl = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { usage: { input_tokens: 1 } } }
      },
    }
    const { AnthropicProvider } = await import('./anthropic.js')
    const provider = new AnthropicProvider({ apiKey: 'test' })

    for await (const _ of provider.createMessageStream!(makeParams(history))) {
      // drain to trigger the request
    }

    expect(capturedAssistantToolUse()).not.toHaveProperty('thought_signature')
    expect(history[0].content).toEqual([
      expect.objectContaining({ thought_signature: SIGNATURE }),
    ])
  })

  it('strips message-level thought_signature in non-streaming cross-provider history', async () => {
    const history = messageSignatureHistory()
    mockCreateImpl = Promise.resolve({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {},
    })
    const { AnthropicProvider } = await import('./anthropic.js')
    const provider = new AnthropicProvider({ apiKey: 'test' })

    await provider.createMessage(makeParams(history))

    expect(capturedAssistantMessage()).not.toHaveProperty('thought_signature')
    expect(history[0].thought_signature).toBe(SIGNATURE)
  })

  it('strips message-level thought_signature in streaming cross-provider history', async () => {
    const history = messageSignatureHistory()
    mockCreateImpl = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { usage: { input_tokens: 1 } } }
      },
    }
    const { AnthropicProvider } = await import('./anthropic.js')
    const provider = new AnthropicProvider({ apiKey: 'test' })

    for await (const _ of provider.createMessageStream!(makeParams(history))) {
      // drain to trigger the request
    }

    expect(capturedAssistantMessage()).not.toHaveProperty('thought_signature')
    expect(history[0].thought_signature).toBe(SIGNATURE)
  })
})
