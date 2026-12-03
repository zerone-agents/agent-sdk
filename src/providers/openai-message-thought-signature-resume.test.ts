import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from '../agent.js'
import { FileSessionStore } from '../store/file-store.js'

/**
 * issue #181 review: message-level thought signatures must survive the real
 * FileSessionStore save -> fresh-instance resume -> next provider request path.
 */

const SIGNATURE = 'offline-message-signature-fixture'
const tmpDirs: string[] = []

interface CapturedMessage {
  role: string
  content?: unknown
  extra_content?: { google?: { thought_signature?: string } }
}

interface CapturedRequest {
  messages: CapturedMessage[]
}

function stubFetch(): CapturedRequest[] {
  const calls: CapturedRequest[] = []
  const responses = [
    {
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
    {
      id: 'chatcmpl-second',
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
  ]

  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)) as CapturedRequest)
    return new Response(JSON.stringify(responses[calls.length - 1]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }))
  return calls
}

function agentOptions(store: FileSessionStore, resume?: string) {
  return {
    model: 'gemini-test',
    apiType: 'openai-completions' as const,
    apiKey: 'k',
    baseURL: 'https://fixture.invalid/v1',
    maxTokens: 1024,
    persistSession: true,
    enableFileRevert: false,
    mcpServers: {},
    store,
    ...(resume ? { resume } : {}),
  }
}

async function drain(agent: Agent, prompt: string): Promise<void> {
  for await (const _ of agent.query(prompt)) {
    // drain to trigger the provider request and persistence
  }
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Gemini assistant-message thought signature resume (issue #181)', () => {
  it('replays the signature after FileSessionStore save and fresh-instance resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sdk-181-resume-'))
    tmpDirs.push(dir)
    const calls = stubFetch()

    const first = new Agent(agentOptions(new FileSessionStore({ dir })))
    await drain(first, 'First question.')
    const sessionId = first.getSessionId()
    await first.close()

    const resumed = new Agent(agentOptions(new FileSessionStore({ dir }), sessionId))
    await drain(resumed, 'Follow-up question.')
    await resumed.close()

    const assistant = calls[1].messages.find((message) => message.role === 'assistant')
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: 'First answer.',
      extra_content: { google: { thought_signature: SIGNATURE } },
    })
  })
})
