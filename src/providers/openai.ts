/**
 * OpenAI Chat Completions API Provider
 *
 * Converts between the SDK's internal Anthropic-like message format
 * and OpenAI's Chat Completions API format.
 *
 * Uses native fetch (no openai SDK dependency required).
 */

import type {
  LLMProvider,
  CreateMessageParams,
  CreateMessageResponse,
  NormalizedMessageParam,
  NormalizedTool,
  NormalizedResponseBlock,
  StreamChunk,
} from './types.js'

// --------------------------------------------------------------------------
// SSE Stream Parsing
// --------------------------------------------------------------------------

const STREAM_IDLE_TIMEOUT_MS = 120_000

async function* parseSSEStream(
  response: Response,
  signal?: AbortSignal,
  onParseError?: (raw: string, error: unknown) => void,
  state?: { sawDone: boolean },
): AsyncGenerator<any> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      if (signal?.aborted) break

      let idleTimer: ReturnType<typeof setTimeout> | undefined
      const readResult = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => {
          idleTimer = setTimeout(() => resolve({ done: true, value: undefined }), STREAM_IDLE_TIMEOUT_MS)
          signal?.addEventListener('abort', () => {
            if (idleTimer) clearTimeout(idleTimer)
            resolve({ done: true, value: undefined })
          }, { once: true })
        }),
      ])
      if (idleTimer) clearTimeout(idleTimer)

      if (readResult.done) break
      if (!readResult.value) break

      buffer += decoder.decode(readResult.value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.startsWith('data: ')) {
          const data = trimmed.slice(6)
          if (data === '[DONE]') {
            // #174: record the sentinel so the caller can distinguish a
            // completed stream from a premature EOF.
            if (state) state.sawDone = true
            return
          }
          try {
            yield JSON.parse(data)
          } catch (err) {
            onParseError?.(data, err)
          }
        }
      }
    }
  } finally {
    await reader.cancel()
    try { await response.body?.cancel() } catch {}
  }
}

// --------------------------------------------------------------------------
// OpenAI-specific types (minimal, just what we need)
// --------------------------------------------------------------------------

interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | null | Array<{ type: string; text?: string; image_url?: { url: string; detail?: string } }>
  reasoning_content?: string | null
  reasoning?: string | null
  tool_calls?: OpenAIToolCall[]
  tool_call_id?: string
  extra_content?: {
    google?: {
      thought_signature?: string
    }
  }
}

interface OpenAIToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
  extra_content?: {
    google?: {
      thought_signature?: string
    }
  }
}

interface OpenAITool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, any>
  }
}

interface OpenAIChatResponse {
  id: string
  choices: Array<{
    index: number
    message: {
      role: 'assistant'
      content: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: OpenAIToolCall[]
      extra_content?: {
        google?: {
          thought_signature?: string
        }
      }
    }
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | string
  }>
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

// --------------------------------------------------------------------------
// Provider
// --------------------------------------------------------------------------

import { createDiagnosticsSink, type DiagnosticsSink } from '../utils/diagnostics.js'
import { normalizeToolInput } from '../utils/tool-input.js'

/**
 * Dual-send (#166): top-level `enable_thinking` is the Alibaba Bailian
 * OpenAI-compatible parameter; `chat_template_kwargs` is the vLLM/self-hosted
 * one. Same value on both — each endpoint reads the one it knows and ignores
 * the other. Adaptive sends neither field (server default).
 */
function applyOpenAIThinking(
  body: Record<string, any>,
  t: { type: string } | undefined,
): void {
  if (t?.type !== 'enabled' && t?.type !== 'disabled') return
  const enableThinking = t.type === 'enabled'
  body.enable_thinking = enableThinking
  body.chat_template_kwargs = { enable_thinking: enableThinking }
}

/**
 * #170: reasoning_effort must AGREE with enable_thinking on OpenAI-compatible
 * endpoints — Bailian 400s on 'xhigh' alongside disabled ("'reasoning_effort'
 * must be 'none' when 'enable_thinking' is false"). Disabled maps effort to
 * 'none' — the official "thinking off" value — rather than omitting the
 * field: omitting would silently drop the user-configured effort (#142's
 * no-silent-drop philosophy), and gateways that ignore enable_thinking but
 * parse effort only receive the "off" intent via 'none'. Known trade-off:
 * a strict-enum gateway that rejects 'none' fails loudly — preferred over
 * silent misconfiguration.
 */
function applyOpenAIReasoning(
  body: Record<string, any>,
  effort: string | undefined,
  t: { type: string } | undefined,
): void {
  if (!effort) return
  body.reasoning_effort = t?.type === 'disabled' ? 'none' : effort
}

function thoughtSignatureField(signature: string | undefined): Pick<StreamChunk, 'thought_signature'> {
  return signature === undefined ? {} : { thought_signature: signature }
}

/**
 * #174: some gateways deliver provider failures as an SSE `data:` frame with
 * an `error` object (HTTP 200 + stream close) — e.g. GLM model routers
 * relaying an upstream interruption as `{"error":{"code":...,"message":...}}`.
 * The frame carries no `choices`, so the previous loop skipped it and the
 * subsequent close was indistinguishable from normal completion. Mirror the
 * Anthropic adapter's contract: fail the operation with the provider error
 * preserved (code/message/type) and the gateway request id when available.
 */
function openaiSSEError(
  error: Record<string, unknown>,
  requestId?: string | null,
): Error & { status: number; error: Record<string, unknown>; requestId?: string } {
  const code = String(error?.code || error?.type || 'unknown')
  const message = String(error?.message || '(no message)')
  const suffix = requestId ? ` (request id: ${requestId})` : ''
  const err = new Error(`OpenAI SSE error: ${code} - ${message}${suffix}`) as Error & {
    status: number
    error: Record<string, unknown>
    requestId?: string
  }
  err.status = 200
  err.error = error
  if (requestId) err.requestId = requestId
  return err
}

export class OpenAIProvider implements LLMProvider {
  readonly apiType = 'openai-completions' as const
  private apiKey: string
  private baseURL: string

  private diagnostics: DiagnosticsSink
  /**
   * #142: OpenAI deprecated `max_tokens` in favor of `max_completion_tokens`
   * (o-series models reject the legacy field). Default is the new field; set
   * this flag ONLY for older OpenAI-compatible endpoints that still require
   * `max_tokens`. Never send both fields.
   */
  private legacyMaxTokens: boolean
  constructor(opts: { apiKey?: string; baseURL?: string; diagnostics?: DiagnosticsSink; legacyMaxTokens?: boolean }) {
    this.diagnostics = opts.diagnostics ?? createDiagnosticsSink()
    this.apiKey = opts.apiKey || ''
    this.baseURL = (opts.baseURL || 'https://api.openai.com/v1').replace(/\/$/, '')
    this.legacyMaxTokens = opts.legacyMaxTokens ?? false
  }

  /** The single limit field to send for a given request (never both). */
  private get maxTokensField(): 'max_completion_tokens' | 'max_tokens' {
    return this.legacyMaxTokens ? 'max_tokens' : 'max_completion_tokens'
  }

  async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
    const messages = this.convertMessages(params.system, params.messages)
    const tools = params.tools ? this.convertTools(params.tools) : undefined

    const body: Record<string, any> = {
      model: params.model,
      [this.maxTokensField]: params.maxTokens,
      messages,
    }

    if (tools && tools.length > 0) {
      body.tools = tools
    }

    applyOpenAIThinking(body, params.thinking)
    applyOpenAIReasoning(body, params.effort, params.thinking)

    let imageFallback = false
    let response = await fetch(`${this.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: params.signal,
    })

    if (!response.ok) {
      const errBody = await response.text().catch(() => '')

      if (this.isImageNotSupportedError(response.status, errBody) && this.hasImageContent(messages)) {
        const strippedMessages = this.stripImageContent(messages)
        const retryBody = { ...body, messages: strippedMessages }
        response = await fetch(`${this.baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(retryBody),
          signal: params.signal,
        })
        if (!response.ok) {
          const retryErrBody = await response.text().catch(() => '')
          const err: any = new Error(
            `OpenAI API error: ${response.status} ${response.statusText}: ${retryErrBody}`,
          )
          err.status = response.status
          throw err
        }
        imageFallback = true
      } else {
        const err: any = new Error(
          `OpenAI API error: ${response.status} ${response.statusText}: ${errBody}`,
        )
        err.status = response.status
        throw err
      }
    }

    const data = (await response.json()) as OpenAIChatResponse

    const result = this.convertResponse(data)
    if (imageFallback) {
      result.warnings = ['Provider does not support image input; images were stripped from the request']
    }
    return result
  }

  async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
    const messages = this.convertMessages(params.system, params.messages)
    const tools = params.tools ? this.convertTools(params.tools) : undefined

    const body: Record<string, any> = {
      model: params.model,
      [this.maxTokensField]: params.maxTokens,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    }

    if (tools && tools.length > 0) {
      body.tools = tools
    }

    applyOpenAIThinking(body, params.thinking)
    applyOpenAIReasoning(body, params.effort, params.thinking)

    let response: Response
    let imageFallback = false
    try {
      response = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: params.signal,
      })
    } catch (err) {
      throw err
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '')

      if (this.isImageNotSupportedError(response.status, errBody) && this.hasImageContent(messages)) {
        const strippedMessages = this.stripImageContent(messages)
        const retryBody = { ...body, messages: strippedMessages }
        response = await fetch(`${this.baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(retryBody),
          signal: params.signal,
        })
        if (!response.ok) {
          const retryErrBody = await response.text().catch(() => '')
          const err: any = new Error(
            `OpenAI API error: ${response.status} ${response.statusText}: ${retryErrBody}`,
          )
          err.status = response.status
          throw err
        }
        imageFallback = true
      } else {
        const err: any = new Error(
          `OpenAI API error: ${response.status} ${response.statusText}: ${errBody}`,
        )
        err.status = response.status
        throw err
      }
    }

    let currentBlockIndex = -1
    const toolCalls: Map<number, { id: string; name: string; arguments: string; thoughtSignature?: string }> = new Map()
    const yieldedToolCallIndices: Set<number> = new Set()
    const completedToolCallIndices: Set<number> = new Set()
    const parseWarnings: string[] = imageFallback
      ? ['Provider does not support image input; images were stripped from the request']
      : []
    // #174: a supported terminal signal is the `[DONE]` sentinel or any
    // choice-level `finish_reason`. Some OpenAI-compatible gateways close the
    // connection after `finish_reason` without sending `[DONE]`, so both count;
    // an EOF without either is an interrupted stream, not a completion.
    const terminal = { sawDone: false }
    let sawFinishReason = false
    const requestId = response.headers.get('x-request-id')

    try {
      for await (const chunk of parseSSEStream(response, params.signal, (raw, _err) => {
        parseWarnings.push(`SSE parse error, dropped chunk: ${raw.slice(0, 100)}`)
      }, terminal)) {
        if (chunk.error) {
          throw openaiSSEError(chunk.error, requestId)
        }

        if (chunk.usage) {
          yield {
            type: 'usage',
            index: -1,
            warnings: parseWarnings.length > 0 ? [...parseWarnings] : undefined,
            usage: {
              input_tokens: chunk.usage.prompt_tokens || 0,
              output_tokens: chunk.usage.completion_tokens || 0,
              totalInputTokens: chunk.usage.prompt_tokens || 0,
              cache_read_input_tokens: (chunk.usage as any)?.prompt_tokens_details?.cached_tokens || undefined,
            },
            rawUsage: chunk.usage,
          }
          parseWarnings.length = 0
        }

        const choice = chunk.choices?.[0]
        if (!choice) continue

        if (choice.finish_reason) sawFinishReason = true

        const delta = choice.delta
        if (!delta) continue

        const messageThoughtSignature = delta.extra_content?.google?.thought_signature
        if (typeof messageThoughtSignature === 'string') {
          yield {
            type: 'message_signature',
            index: -1,
            message_thought_signature: messageThoughtSignature,
          }
        }

        const reasoningContent = delta.reasoning_content || delta.reasoning
        if (reasoningContent) {
          yield {
            type: 'thinking',
            index: currentBlockIndex,
            delta: reasoningContent,
          }
        }

        if (delta.content) {
          yield {
            type: 'text',
            index: currentBlockIndex,
            delta: delta.content,
          }
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const index = tc.index || 0
            currentBlockIndex = index

            if (!toolCalls.has(index)) {
              toolCalls.set(index, { id: tc.id || '', name: '', arguments: '' })
            }

            const call = toolCalls.get(index)!

            if (tc.id) {
              call.id = tc.id
            }
            if (tc.function?.name) {
              call.name += tc.function.name
            }
            if (tc.function?.arguments) {
              call.arguments += tc.function.arguments
            }

            const thoughtSignature = tc.extra_content?.google?.thought_signature
            const signatureArrived = typeof thoughtSignature === 'string'
            if (signatureArrived) {
              call.thoughtSignature = thoughtSignature
            }

            if (!yieldedToolCallIndices.has(index) && call.name) {
              yield {
                type: 'tool_use',
                index,
                id: call.id,
                name: call.name,
                input: '',
                ...thoughtSignatureField(call.thoughtSignature),
              }
              yieldedToolCallIndices.add(index)
            } else if (signatureArrived && call.name) {
              // Emit signature-only updates immediately. If the caller aborts
              // before the provider's post-loop flush, the engine has still
              // consumed the signature and can persist it with the partial
              // tool_use history. The accumulator merges by index, so this
              // does not duplicate tool execution.
              yield {
                type: 'tool_use',
                index,
                id: call.id,
                name: call.name,
                ...thoughtSignatureField(thoughtSignature),
              }
            }
          }
        }

        if (choice.finish_reason) {
          for (const [index, call] of toolCalls) {
            if (call.name && !completedToolCallIndices.has(index)) {
              yield {
                type: 'tool_use',
                index,
                id: call.id,
                name: call.name,
                input: call.arguments,
                ...thoughtSignatureField(call.thoughtSignature),
              }
              completedToolCallIndices.add(index)
            }
          }
        }
      }
    } catch (streamErr) {
      for (const [index, call] of toolCalls) {
        if (call.name && !completedToolCallIndices.has(index)) {
          yield {
            type: 'tool_use',
            index,
            id: call.id,
            name: call.name,
            input: call.arguments,
            ...thoughtSignatureField(call.thoughtSignature),
          }
          completedToolCallIndices.add(index)
        }
      }
      throw streamErr
    }

    for (const [index, call] of toolCalls) {
      if (call.name && !completedToolCallIndices.has(index)) {
        yield {
          type: 'tool_use',
          index,
          id: call.id,
          name: call.name,
          input: call.arguments,
          ...thoughtSignatureField(call.thoughtSignature),
        }
      }
    }

    // #174: EOF without a supported terminal signal is an interrupted stream —
    // fail the operation instead of emitting `done` like a normal completion.
    // Caller-initiated aborts keep the legacy graceful finish (the engine
    // breaks its consumption loop on abort and does not expect a throw).
    if (!terminal.sawDone && !sawFinishReason && !params.signal?.aborted) {
      throw Object.assign(
        new Error('OpenAI stream ended without completion ([DONE]/finish_reason not received)'),
        { streamInterrupted: true },
      )
    }

    yield { type: 'done', index: -1 }
  }

  private ensureToolCallResponses(messages: OpenAIChatMessage[]): void {
    const i = messages.length - 1
    for (let j = i; j >= 0; j--) {
      const msg = messages[j]
      if (msg.role !== 'assistant' || !msg.tool_calls || msg.tool_calls.length === 0) continue

      const respondedIds = new Set<string>()
      for (let k = j + 1; k < messages.length; k++) {
        const next = messages[k]
        if (next.role === 'assistant') break
        if (next.role === 'tool' && next.tool_call_id) {
          respondedIds.add(next.tool_call_id)
        }
      }

      const missing = msg.tool_calls.filter(tc => !respondedIds.has(tc.id))
      if (missing.length > 0) {
        this.diagnostics.debug(`[OpenAI] ensureToolCallResponses: inserting ${missing.length} placeholder(s) for missing tool_call_ids: ${missing.map(tc => tc.id).join(', ')}`)
        const placeholders: OpenAIChatMessage[] = missing.map(tc => ({
          role: 'tool' as const,
          tool_call_id: tc.id,
          content: 'Tool execution result was lost during context compaction.',
        }))
        messages.splice(j + 1, 0, ...placeholders)
      }
    }
  }

  // --------------------------------------------------------------------------
  // Image Fallback Helpers
  // --------------------------------------------------------------------------

  private isImageNotSupportedError(status: number, body: string): boolean {
    if (status !== 404 && status !== 400) return false
    const lower = body.toLowerCase()
    if (lower.includes('image') && (lower.includes('not support') || lower.includes('no endpoint'))) return true
    if (lower.includes('unknown variant') && lower.includes('image_url')) return true
    if (lower.includes('image') && lower.includes('not supported')) return true
    return false
  }

  private hasImageContent(messages: OpenAIChatMessage[]): boolean {
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === 'image_url') return true
        }
      }
    }
    return false
  }

  private stripImageContent(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      const stripped = msg.content.filter((part) => part.type !== 'image_url')
      if (stripped.length === 0) {
        return { ...msg, content: '(image content removed)' }
      }
      const textParts = stripped.filter((p) => p.type === 'text').map((p) => p.text).filter(Boolean)
      if (textParts.length > 0 && stripped.every((p) => p.type === 'text')) {
        return { ...msg, content: textParts.join('\n') }
      }
      return { ...msg, content: stripped }
    })
  }

  // --------------------------------------------------------------------------
  // Message Conversion: Internal → OpenAI
  // --------------------------------------------------------------------------

  private convertMessages(
    system: string,
    messages: NormalizedMessageParam[],
  ): OpenAIChatMessage[] {
    const result: OpenAIChatMessage[] = []

    // System prompt as first message
    if (system) {
      result.push({ role: 'system', content: system })
    }

    for (const msg of messages) {
      if (msg.role === 'user') {
        this.convertUserMessage(msg, result)
      } else if (msg.role === 'assistant') {
        this.convertAssistantMessage(msg, result)
      }
    }

    this.ensureToolCallResponses(result)

    return result
  }

  private convertUserMessage(
    msg: NormalizedMessageParam,
    result: OpenAIChatMessage[],
  ): void {
    if (typeof msg.content === 'string') {
      result.push({ role: 'user', content: msg.content })
      return
    }

    const textParts: string[] = []
    const toolResults: Array<{ tool_use_id: string; content: string; is_error?: boolean }> = []
    const mediaAttachments: Array<{ mime: string; data: string }> = []

    const blockTypes = (msg.content as any[]).map((b: any) => b.type)

    for (const block of msg.content) {
      if (block.type === 'text') {
        textParts.push(block.text)
      } else if (block.type === 'image' && (block as any).source?.type === 'base64') {
        mediaAttachments.push({ mime: (block as any).source.media_type, data: (block as any).source.data })
      } else if (block.type === 'tool_result') {
        if (Array.isArray(block.content)) {
          const textFromBlocks: string[] = []
          for (const b of block.content as any[]) {
            if (b.type === 'text') {
              textFromBlocks.push(b.text)
            } else if (b.type === 'image' && b.source?.type === 'base64') {
              mediaAttachments.push({ mime: b.source.media_type, data: b.source.data })
            }
          }
          toolResults.push({
            tool_use_id: block.tool_use_id,
            content: textFromBlocks.join('\n') || '(media content)',
            is_error: (block as any).is_error,
          })
        } else {
          toolResults.push({
            tool_use_id: block.tool_use_id,
            content: block.content,
            is_error: (block as any).is_error,
          })
        }
      }
    }

    // Tool results become separate tool messages.
    // OpenAI Chat Completions has no native is_error field, so we surface it
    // via a `[ERROR]` prefix on the content (Anthropic passes is_error natively).
    for (const tr of toolResults) {
      const content = tr.is_error ? `[ERROR] ${tr.content}` : tr.content
      result.push({
        role: 'tool',
        tool_call_id: tr.tool_use_id,
        content,
      })
    }

    // Text parts become a user message
    if (textParts.length > 0) {
      result.push({ role: 'user', content: textParts.join('\n') })
    }

    if (mediaAttachments.length > 0) {
      const userParts: Array<{ type: string; text?: string; image_url?: { url: string; detail?: string } }> = [
        { type: 'text', text: 'Attached image(s) from tool result:' },
      ]
      for (const att of mediaAttachments) {
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${att.mime};base64,${att.data}` },
        })
      }
      result.push({ role: 'user', content: userParts })
    }
  }

  private convertAssistantMessage(
    msg: NormalizedMessageParam,
    result: OpenAIChatMessage[],
  ): void {
    if (typeof msg.content === 'string') {
      const assistantMsg: OpenAIChatMessage = { role: 'assistant', content: msg.content }
      if (typeof msg.thought_signature === 'string') {
        assistantMsg.extra_content = {
          google: { thought_signature: msg.thought_signature },
        }
      }
      result.push(assistantMsg)
      return
    }

    const textParts: string[] = []
    const toolCalls: OpenAIToolCall[] = []
    const thinkingParts: string[] = []

    for (const block of msg.content) {
      if (block.type === 'text') {
        textParts.push(block.text)
      } else if (block.type === 'thinking') {
        thinkingParts.push((block as any).thinking || '')
      } else if (block.type === 'tool_use') {
        const toolCall: OpenAIToolCall = {
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: typeof block.input === 'string'
              ? block.input
              : JSON.stringify(block.input),
          },
        }
        if (typeof block.thought_signature === 'string') {
          toolCall.extra_content = {
            google: { thought_signature: block.thought_signature },
          }
        }
        toolCalls.push(toolCall)
      }
    }

    if (textParts.length === 0 && toolCalls.length === 0 && typeof msg.thought_signature !== 'string') {
      return
    }

    const assistantMsg: OpenAIChatMessage = {
      role: 'assistant',
      content: textParts.length > 0 ? textParts.join('\n') : null,
    }

    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls
    }

    if (thinkingParts.length > 0) {
      assistantMsg.reasoning_content = thinkingParts.join('\n')
    }

    if (typeof msg.thought_signature === 'string') {
      assistantMsg.extra_content = {
        google: { thought_signature: msg.thought_signature },
      }
    }

    result.push(assistantMsg)
  }

  // --------------------------------------------------------------------------
  // Tool Conversion: Internal → OpenAI
  // --------------------------------------------------------------------------

  private convertTools(tools: NormalizedTool[]): OpenAITool[] {
    return tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
      },
    }))
  }

  // --------------------------------------------------------------------------
  // Response Conversion: OpenAI → Internal
  // --------------------------------------------------------------------------

  private convertResponse(data: OpenAIChatResponse): CreateMessageResponse {
    const choice = data.choices[0]
    if (!choice) {
      return {
        content: [{ type: 'text', text: '' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 0, output_tokens: 0, totalInputTokens: 0 },
      }
    }

    const content: NormalizedResponseBlock[] = []

    // Add thinking content (before text, matches streaming order)
    const reasoningContent = choice.message.reasoning_content || choice.message.reasoning
    if (reasoningContent) {
      content.push({ type: 'thinking', thinking: reasoningContent })
    }

    // Add text content
    if (choice.message.content) {
      content.push({ type: 'text', text: choice.message.content })
    }

    // Add tool calls
    // #144: non-streaming parse entry point — same bounded normalization as
    // the stream accumulator; unrecoverable arguments keep the transcript
    // API-valid ({}) and are recorded for the executor to report.
    const toolInputErrors: NonNullable<CreateMessageResponse['toolInputErrors']> = []
    if (choice.message.tool_calls) {
      for (const tc of choice.message.tool_calls) {
        const norm = normalizeToolInput(tc.function.arguments)
        let input: any
        if (norm.ok) {
          input = norm.value
        } else {
          input = {}
          toolInputErrors.push({ id: tc.id, kind: norm.kind, raw: tc.function.arguments, offset: norm.offset, received: norm.received })
        }

        const thoughtSignature = tc.extra_content?.google?.thought_signature
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input,
          ...(typeof thoughtSignature === 'string' ? { thought_signature: thoughtSignature } : {}),
        })
      }
    }

    // If no content at all, add empty text
    if (content.length === 0) {
      content.push({ type: 'text', text: '' })
    }

    // Map finish_reason to our normalized stop reasons
    const stopReason = this.mapFinishReason(choice.finish_reason)
    const messageThoughtSignature = choice.message.extra_content?.google?.thought_signature

    return {
      content,
      stopReason,
      usage: {
        input_tokens: data.usage?.prompt_tokens || 0,
        output_tokens: data.usage?.completion_tokens || 0,
        totalInputTokens: data.usage?.prompt_tokens || 0,
        cache_read_input_tokens: (data.usage as any)?.prompt_tokens_details?.cached_tokens || undefined,
      },
      rawUsage: data.usage,
      // #144: format errors recorded at this non-streaming parse entry point
      ...(toolInputErrors.length > 0 ? { toolInputErrors } : {}),
      ...(typeof messageThoughtSignature === 'string'
        ? { thought_signature: messageThoughtSignature }
        : {}),
    }
  }

  private mapFinishReason(
    reason: string,
  ): 'end_turn' | 'max_tokens' | 'tool_use' | string {
    switch (reason) {
      case 'stop':
        return 'end_turn'
      case 'length':
        return 'max_tokens'
      case 'tool_calls':
        return 'tool_use'
      default:
        return reason
    }
  }
}
