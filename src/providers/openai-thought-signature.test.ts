import { describe, it, expect, vi, afterEach } from 'vitest'
import { OpenAIProvider } from './openai.js'
import { buildResponseFromChunks } from '../engine/stream-parser.js'
import type { CreateMessageParams, NormalizedMessageParam, StreamChunk } from './types.js'

/**
 * issue #178: Gemini-compatible OpenAI endpoints return an opaque thought
 * signature on the function call that carried it. The adapter must preserve
 * that signature through normalization/history and send it back on the same
 * tool call in the next request; unsigned sibling calls stay unsigned.
 */

const SIGNATURE = 'offline-tool-signature-fixture'

const SIGNED_TOOL_CALLS = [
  {
    id: 'fixture-first',
    type: 'function',
    function: { name: 'first_tool', arguments: '{"value":1}' },
    extra_content: { google: { thought_signature: SIGNATURE } },
  },
  {
    id: 'fixture-second',
    type: 'function',
    function: { name: 'second_tool', arguments: '{"value":2}' },
  },
]

interface CapturedToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
  extra_content?: { google?: { thought_signature?: string } }
}

interface CapturedRequest {
  messages: Array<{
    role: string
    tool_calls?: CapturedToolCall[]
  }>
}

function makeParams(overrides: Partial<CreateMessageParams> = {}): CreateMessageParams {
  return {
    model: 'gemini-test',
    maxTokens: 1024,
    system: 'Reply briefly.',
    messages: [{ role: 'user', content: 'Use the tools.' }],
    ...overrides,
  }
}

function toolResultHistory(content: NormalizedMessageParam['content']): NormalizedMessageParam[] {
  return [
    { role: 'assistant', content },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'fixture-first', content: 'first result' },
        { type: 'tool_result', tool_use_id: 'fixture-second', content: 'second result' },
      ],
    },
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

function assistantToolCalls(request: CapturedRequest): CapturedToolCall[] | undefined {
  return request.messages.find((message) => message.role === 'assistant')?.tool_calls
}

const SUCCESS_JSON = {
  id: 'chatcmpl-test',
  choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}

afterEach(() => vi.unstubAllGlobals())

describe('OpenAIProvider Gemini thought-signature round trip (issue #178)', () => {
  it('preserves a JSON tool-call signature on the same call in the next request', async () => {
    const calls = stubFetch([
      {
        json: {
          id: 'chatcmpl-first',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: SIGNED_TOOL_CALLS },
            finish_reason: 'tool_calls',
          }],
        },
      },
      { json: SUCCESS_JSON },
    ])
    const provider = new OpenAIProvider({ apiKey: 'k' })

    const first = await provider.createMessage(makeParams())
    expect(first.content).toEqual([
      {
        type: 'tool_use',
        id: 'fixture-first',
        name: 'first_tool',
        input: { value: 1 },
        thought_signature: SIGNATURE,
      },
      { type: 'tool_use', id: 'fixture-second', name: 'second_tool', input: { value: 2 } },
    ])

    await provider.createMessage(makeParams({ messages: toolResultHistory(first.content) }))

    const toolCalls = assistantToolCalls(calls[1])
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls![0]).toEqual(SIGNED_TOOL_CALLS[0])
    expect(toolCalls![1]).toEqual(SIGNED_TOOL_CALLS[1])
    expect(toolCalls![1]).not.toHaveProperty('extra_content')
  })

  it('preserves a late signature-only SSE delta through stream accumulation and history', async () => {
    const frames = [
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'fixture-first',
                type: 'function',
                function: { name: 'first_tool', arguments: '{"value":1}' },
              },
              {
                index: 1,
                id: 'fixture-second',
                type: 'function',
                function: { name: 'second_tool', arguments: '{"value":2}' },
              },
            ],
          },
        }],
      },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              extra_content: { google: { thought_signature: SIGNATURE } },
            }],
          },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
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

    expect(first.content).toEqual([
      {
        type: 'tool_use',
        id: 'fixture-first',
        name: 'first_tool',
        input: { value: 1 },
        thought_signature: SIGNATURE,
      },
      { type: 'tool_use', id: 'fixture-second', name: 'second_tool', input: { value: 2 } },
    ])

    await provider.createMessage(makeParams({ messages: toolResultHistory(first.content) }))

    const toolCalls = assistantToolCalls(calls[1])
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls![0]).toEqual(SIGNED_TOOL_CALLS[0])
    expect(toolCalls![1]).toEqual(SIGNED_TOOL_CALLS[1])
    expect(toolCalls![1]).not.toHaveProperty('extra_content')
  })

  it('emits a signature-only delta immediately so caller abort keeps it in partial history', async () => {
    // A gateway may send the signature after the finish frame. The final
    // tool_use chunk then has the full input but no signature yet; if the
    // caller aborts before the provider's post-loop flush, only an immediately
    // emitted signature update can preserve it in the accumulated history.
    const frames = [
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'fixture-first',
              type: 'function',
              function: { name: 'first_tool', arguments: '{"value":1}' },
            }],
          },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              extra_content: { google: { thought_signature: SIGNATURE } },
            }],
          },
        }],
      },
      '[DONE]',
    ]
    stubFetch([{
      body: frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join(''),
    }])
    const controller = new AbortController()
    const provider = new OpenAIProvider({ apiKey: 'k' })
    const chunks: StreamChunk[] = []

    for await (const chunk of provider.createMessageStream(makeParams({ signal: controller.signal }))) {
      chunks.push(chunk)
      if (chunk.type === 'tool_use' && chunk.thought_signature === SIGNATURE) {
        controller.abort()
        break
      }
    }

    const partial = buildResponseFromChunks(chunks)
    expect(partial.content).toEqual([{
      type: 'tool_use',
      id: 'fixture-first',
      name: 'first_tool',
      input: { value: 1 },
      thought_signature: SIGNATURE,
    }])
    expect(chunks.some((chunk) => chunk.type === 'done')).toBe(false)
  })

  it('keeps name and signature on the first chunk when they arrive in the same delta', async () => {
    const frames = [
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'fixture-first',
              type: 'function',
              function: { name: 'first_tool', arguments: '{"value":1}' },
              extra_content: { google: { thought_signature: SIGNATURE } },
            }],
          },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      '[DONE]',
    ]
    stubFetch([{
      body: frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join(''),
    }])
    const provider = new OpenAIProvider({ apiKey: 'k' })
    const chunks: StreamChunk[] = []
    for await (const chunk of provider.createMessageStream(makeParams())) chunks.push(chunk)

    const toolChunks = chunks.filter((chunk) => chunk.type === 'tool_use')
    expect(toolChunks[0]).toMatchObject({
      index: 0,
      id: 'fixture-first',
      name: 'first_tool',
      thought_signature: SIGNATURE,
    })
    expect(toolChunks.some((chunk) => chunk.type === 'tool_use' && !chunk.name)).toBe(false)
  })
})
