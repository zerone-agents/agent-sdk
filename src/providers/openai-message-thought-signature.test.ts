import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider } from './openai.js'
import { buildResponseFromChunks } from '../engine/stream-parser.js'
import type { CreateMessageParams, NormalizedMessageParam, StreamChunk } from './types.js'

/**
 * issue #181: Gemini-compatible endpoints may attach an opaque thought
 * signature to the assistant message itself (not a tool call). Preserve it
 * exactly on that assistant message when the next user turn is sent.
 */

const SIGNATURE = 'offline-message-signature-fixture'

interface CapturedMessage {
  role: string
  content?: unknown
  extra_content?: { google?: { thought_signature?: string } }
  tool_calls?: unknown[]
}

interface CapturedRequest {
  messages: CapturedMessage[]
}

function makeParams(overrides: Partial<CreateMessageParams> = {}): CreateMessageParams {
  return {
    model: 'gemini-test',
    maxTokens: 1024,
    system: 'Reply briefly.',
    messages: [{ role: 'user', content: 'First question.' }],
    ...overrides,
  }
}

function nextTurnHistory(first: { content: NormalizedMessageParam['content']; thought_signature?: string }): NormalizedMessageParam[] {
  return [
    { role: 'assistant', content: first.content, thought_signature: first.thought_signature },
    { role: 'user', content: 'Follow-up question.' },
  ]
}

function stubFetch(responses: Array<{ json?: unknown; body?: string }>): CapturedRequest[] {
  const calls: CapturedRequest[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)) as CapturedRequest)
    const response = responses[calls.length - 1]
    return response.json !== undefined
      ? new Response(JSON.stringify(response.json), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      : new Response(response.body ?? '', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
  }))
  return calls
}

function assistantMessage(request: CapturedRequest): CapturedMessage {
  return request.messages.find((message) => message.role === 'assistant')!
}

const SUCCESS_JSON = {
  id: 'chatcmpl-second',
  choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}

afterEach(() => vi.unstubAllGlobals())

describe('OpenAIProvider Gemini assistant-message thought signature (issue #181)', () => {
  it('round-trips a JSON message signature on the original assistant message', async () => {
    const calls = stubFetch([
      {
        json: {
          id: 'chatcmpl-first',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: 'First answer.',
              extra_content: { google: { thought_signature: SIGNATURE } },
            },
            finish_reason: 'stop',
          }],
        },
      },
      { json: SUCCESS_JSON },
    ])
    const provider = new OpenAIProvider({ apiKey: 'k' })

    const first = await provider.createMessage(makeParams())
    expect(first.thought_signature).toBe(SIGNATURE)

    await provider.createMessage(makeParams({ messages: nextTurnHistory(first) }))

    const assistant = assistantMessage(calls[1])
    expect(assistant.content).toBe('First answer.')
    expect(assistant.extra_content).toEqual({ google: { thought_signature: SIGNATURE } })
    expect(assistant).not.toHaveProperty('tool_calls')
  })

  it('round-trips a signature-only SSE delta through accumulation and the next request', async () => {
    const frames = [
      { choices: [{ index: 0, delta: { content: 'First answer.' } }] },
      {
        choices: [{
          index: 0,
          delta: { extra_content: { google: { thought_signature: SIGNATURE } } },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]
    const calls = stubFetch([
      { body: frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('') },
      { json: SUCCESS_JSON },
    ])
    const provider = new OpenAIProvider({ apiKey: 'k' })

    const chunks: StreamChunk[] = []
    for await (const chunk of provider.createMessageStream(makeParams())) chunks.push(chunk)
    const first = buildResponseFromChunks(chunks)
    expect(first.thought_signature).toBe(SIGNATURE)

    await provider.createMessage(makeParams({ messages: nextTurnHistory(first) }))

    const assistant = assistantMessage(calls[1])
    expect(assistant.content).toBe('First answer.')
    expect(assistant.extra_content).toEqual({ google: { thought_signature: SIGNATURE } })
    expect(assistant).not.toHaveProperty('tool_calls')
  })

  it('replays a signature-only SSE response instead of dropping the assistant message', async () => {
    const frames = [
      {
        choices: [{
          index: 0,
          delta: { extra_content: { google: { thought_signature: SIGNATURE } } },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]
    const calls = stubFetch([
      { body: frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('') },
      { json: SUCCESS_JSON },
    ])
    const provider = new OpenAIProvider({ apiKey: 'k' })

    const chunks: StreamChunk[] = []
    for await (const chunk of provider.createMessageStream(makeParams())) chunks.push(chunk)
    const first = buildResponseFromChunks(chunks)
    expect(first.content).toEqual([])
    expect(first.thought_signature).toBe(SIGNATURE)

    await provider.createMessage(makeParams({ messages: nextTurnHistory(first) }))

    const assistant = assistantMessage(calls[1])
    expect(assistant.content).toBeNull()
    expect(assistant.extra_content).toEqual({ google: { thought_signature: SIGNATURE } })
    expect(assistant).not.toHaveProperty('tool_calls')
  })

  it('does not invent a signature for an unsigned assistant message', async () => {
    const calls = stubFetch([
      {
        json: {
          id: 'chatcmpl-first',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'Unsigned answer.' },
            finish_reason: 'stop',
          }],
        },
      },
      { json: SUCCESS_JSON },
    ])
    const provider = new OpenAIProvider({ apiKey: 'k' })

    const first = await provider.createMessage(makeParams())
    expect(first.thought_signature).toBeUndefined()

    await provider.createMessage(makeParams({ messages: nextTurnHistory(first) }))

    expect(assistantMessage(calls[1])).not.toHaveProperty('extra_content')
  })
})
