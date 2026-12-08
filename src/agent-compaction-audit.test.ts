import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from './agent.js'
import { FileSessionStore } from './store/file-store.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider, NormalizedMessageParam } from './providers/types.js'
import type { SDKCompactMessage } from './types.js'

const tmpDirs: string[] = []
const SUMMARY_SYSTEM_PREFIX = 'You are a conversation summarizer.'

function makeProvider(): LLMProvider {
  let summaries = 0
  return {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      if (!params.system.startsWith(SUMMARY_SYSTEM_PREFIX)) throw new Error('unexpected provider call')
      summaries++
      return {
        content: [{ type: 'text', text: `Summary ${summaries}` }],
        stopReason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
      }
    },
  }
}

async function drainCompact(agent: Agent): Promise<SDKCompactMessage[]> {
  const events: SDKCompactMessage[] = []
  for await (const event of agent.compactStream({ protectedQueries: 1, toolProtectedQueries: 1 })) {
    events.push(event)
  }
  return events
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('repeated compact audit history (issue #188)', () => {
  it('persists every successful same-length compact through FileSessionStore close and reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sdk-188-audit-'))
    tmpDirs.push(dir)
    const store = new FileSessionStore({ dir })
    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused',
      store,
      cwd: dir,
      settingSources: [],
      enableFileRevert: false,
      mcpServers: {},
      persistSession: true,
    })
    await agent.getMessageHistory()
    const internals = agent as unknown as { provider: LLMProvider; history: NormalizedMessageParam[] }
    internals.provider = makeProvider()
    internals.history = [
      { role: 'user', id: 'q1', content: 'query one' },
      { role: 'assistant', id: 'a1', content: 'answer one' },
      { role: 'user', id: 'q2', content: 'query two' },
      { role: 'assistant', id: 'a2', content: 'answer two' },
    ]

    const emitted: string[] = []
    try {
      for (let index = 0; index < 3; index++) {
        const events = await drainCompact(agent)
        const end = events.find((event) => event.phase === 'end')
        expect(end?.summary).toBe(`Summary ${index + 1}`)
        emitted.push(end!.summary!)
      }
    } finally {
      await agent.close()
    }

    const reopened = new FileSessionStore({ dir })
    const sessionId = agent.getSessionId()
    const state = await reopened.loadSession(sessionId)
    expect(state).not.toBeNull()
    const audit = await reopened.loadHistory(sessionId, state!.currentBranchId, { includeSuperseded: true })
    const summaries = audit.records
      .filter((record) => record.kind === 'summary' && record.message.role === 'user')
      .map((record) => String(record.message.content))
    expect(summaries).toHaveLength(emitted.length)
    for (const summary of emitted) expect(summaries.join('\n')).toContain(summary)

    const context = await reopened.loadContext(sessionId, state!.currentBranchId)
    const contextText = JSON.stringify(context)
    expect(contextText).toContain('Summary 3')
    expect(contextText).not.toContain('Summary 1')
    expect(contextText).not.toContain('Summary 2')
  })
})
