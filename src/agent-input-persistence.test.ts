import { describe, expect, it } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { importLegacySession } from './store/import.js'
import { CoordinatorUnknownError, WriteCoordinator } from './store/coordinator.js'
import { SessionCloseTimeoutError, WriteNotAuthorizedError } from './store/errors.js'
import type { CommitEntryOpts } from './store/session-store.js'
import type { OperationReceipt, PreparedOperation } from './store/types.js'
import type { SnapshotEngine } from './snapshot/index.js'
import type { AgentOptions, ContentBlockParam, SDKMessage, SDKUserMessage, ToolDefinition } from './types.js'
import type {
  CreateMessageParams,
  CreateMessageResponse,
  LLMProvider,
  NormalizedMessageParam,
  StreamChunk,
} from './providers/types.js'

function injectProvider(agent: Agent, provider: LLMProvider): void {
  ;(agent as unknown as { provider: LLMProvider }).provider = provider
}

function textProvider(onRequest?: (messages: NormalizedMessageParam[]) => void): LLMProvider {
  return {
    apiType: 'anthropic-messages',
    async createMessage(): Promise<CreateMessageResponse> {
      throw new Error('not used')
    },
    async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
      onRequest?.(params.messages)
      yield { type: 'text', index: 0, delta: 'done' }
      yield { type: 'done', index: -1 }
    },
  }
}

function makeAgent(
  store: InMemorySessionStore,
  coordinator: WriteCoordinator,
  sessionId: string,
  extra: Partial<AgentOptions> = {},
): Agent {
  return new Agent({
    model: 'test-model',
    apiKey: 'test-key',
    apiType: 'anthropic-messages',
    includePartialMessages: true,
    store,
    coordinator,
    sessionId,
    enableFileRevert: false,
    mcpServers: {},
    ...extra,
  })
}

function textOf(message: NormalizedMessageParam): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
}

function hasImage(messages: NormalizedMessageParam[]): boolean {
  return messages.some((message) =>
    Array.isArray(message.content) && message.content.some((block) =>
      block.type === 'image'
      || (block.type === 'tool_result' && Array.isArray(block.content)
        && block.content.some((sub) => sub?.type === 'image')),
    ),
  )
}

async function drain(
  agent: Agent,
  prompt: Parameters<Agent['query']>[0],
  overrides?: Parameters<Agent['query']>[1],
): Promise<SDKMessage[]> {
  const events: SDKMessage[] = []
  for await (const event of agent.query(prompt, overrides)) events.push(event)
  return events
}

function requireSingleUserEvent(events: SDKMessage[]): SDKUserMessage {
  const users = events.filter((event): event is SDKUserMessage => event.type === 'user')
  if (users.length !== 1) throw new Error(`expected one user event, got ${users.length}`)
  return users[0]!
}

async function seedUserMessage(
  sessionId: string,
  coordinator: WriteCoordinator,
  text: string,
): Promise<void> {
  await coordinator.execute(sessionId, {
    kind: 'checkpoint',
    expectedRevision: null,
    changeSet: {
      kind: 'checkpoint',
      branchId: 'b1',
      metadataPatch: {},
      newRecords: [{
        recordId: crypto.randomUUID(),
        message: { id: crypto.randomUUID(), role: 'user', content: text },
        actor: { kind: 'main' },
      }],
    },
  })
}

class FailFirstRetryCoordinator extends WriteCoordinator {
  readonly attempts: PreparedOperation[] = []

  override async retry(sessionId: string, prepared: PreparedOperation): Promise<OperationReceipt> {
    this.attempts.push(prepared)
    if (this.attempts.length === 1) {
      throw new CoordinatorUnknownError(sessionId, prepared, new Error('injected pre-write failure'))
    }
    return super.retry(sessionId, prepared)
  }
}

describe('durable accepted input (issue #195)', () => {
  it('checkpoints the accepted user message before the provider call and exposes its receipt', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const sessionId = 'durable-before-provider'
    const captured: { context: NormalizedMessageParam[] | null } = { context: null }

    const agent = makeAgent(store, coordinator, sessionId, {
      snapshotEngine: { track: async () => 'before-hash' } as unknown as SnapshotEngine,
    })
    const inner = textProvider()
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        const state = await store.loadSession(sessionId)
        captured.context = state
          ? await store.loadContext(sessionId, state.currentBranchId)
          : null
        yield* inner.createMessageStream!(params)
      },
    })

    const events = await drain(agent, 'remember this input')

    const userEvent = requireSingleUserEvent(events)
    const contextAtProviderCall = captured.context
    expect(contextAtProviderCall).not.toBeNull()
    if (contextAtProviderCall === null) throw new Error('provider context not captured')
    expect(contextAtProviderCall.filter((message) => message.role === 'user').map(textOf))
      .toEqual(['remember this input'])
    expect(contextAtProviderCall[0]?._snapshot).toEqual({ beforeHash: 'before-hash' })
    expect(userEvent.persisted).toBe(true)
    expect(userEvent.operationId).toBeTruthy()
    expect(userEvent.revision).toBe(1)
    if (!userEvent.operationId) throw new Error('operationId missing')
    const receipt = await coordinator.query(sessionId, userEvent.operationId)
    expect(receipt?.kind).toBe('checkpoint')

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('session not persisted')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.map(textOf)).toEqual(['remember this input', 'done'])
  })

  it('keeps the accepted input after a fenced final checkpoint and resumes it exactly once', async () => {
    const sessionId = 'durable-fenced-session'
    const authA = { ownerId: 'executor-a', epoch: 1 }
    const authB = { ownerId: 'executor-b', epoch: 2 }
    const store = new InMemorySessionStore({ fencing: { initialAuth: authA } })
    const coordinatorA = new WriteCoordinator({ store, fencing: { identity: authA } })

    let expired = false
    const agent = makeAgent(store, coordinatorA, sessionId)
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (!expired) {
          expired = true
          yield { type: 'text', index: 0, delta: 'partial output' }
          store.expireAuthorization()
          throw new Error('connection lost after lease expiry')
        }
        yield { type: 'text', index: 0, delta: 'continued' }
        yield { type: 'done', index: -1 }
      },
    })

    await expect(drain(agent, 'long running task')).rejects.toThrow(WriteNotAuthorizedError)

    const persisted = await store.loadSession(sessionId)
    expect(persisted).not.toBeNull()
    if (!persisted) throw new Error('session missing')
    const persistedContext = await store.loadContext(sessionId, persisted.currentBranchId)
    expect(persistedContext.map((message) => [message.role, textOf(message)])).toEqual([
      ['user', 'long running task'],
    ])

    store.refreshAuthorization(authB)
    const coordinatorB = new WriteCoordinator({ store, fencing: { identity: authB } })
    const resumed = makeAgent(store, coordinatorB, sessionId, { resume: sessionId })
    const resumedRequests: NormalizedMessageParam[][] = []
    injectProvider(resumed, textProvider((messages) => resumedRequests.push(messages)))

    await drain(resumed, 'continue')

    expect(resumedRequests).toHaveLength(1)
    expect(JSON.stringify(resumedRequests[0]).match(/long running task/g)).toHaveLength(1)
    expect(JSON.stringify(resumedRequests[0]).match(/continue/g)).toHaveLength(1)

    const finalState = await store.loadSession(sessionId)
    if (!finalState) throw new Error('final session missing')
    const finalContext = await store.loadContext(sessionId, finalState.currentBranchId)
    expect(finalContext.map((message) => [message.role, textOf(message)])).toEqual([
      ['user', 'long running task'],
      ['user', 'continue'],
      ['assistant', 'done'],
    ])
  })
})

describe('accepted input failure and mutation semantics (issue #195 review)', () => {
  it('does not resubmit an input whose early checkpoint failed with an unknown result', async () => {
    const sessionId = 'p1-unknown-input'
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')

    const coordinator = new FailFirstRetryCoordinator({ store })
    let modelCalls = 0
    const agent = makeAgent(store, coordinator, sessionId, { resume: sessionId })
    injectProvider(agent, textProvider(() => { modelCalls++ }))

    const events: SDKMessage[] = []
    await expect((async () => {
      for await (const event of agent.query('unconfirmed instruction')) events.push(event)
    })()).rejects.toBeInstanceOf(CoordinatorUnknownError)

    expect(modelCalls).toBe(0)
    expect(events.filter((event) => event.type === 'user')).toHaveLength(0)
    expect(coordinator.attempts).toHaveLength(1)
    const failedOperationId = coordinator.attempts[0]!.operationId
    expect(await coordinator.query(sessionId, failedOperationId)).toBeNull()

    await agent.close()
    expect(coordinator.attempts).toHaveLength(1)
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('session missing')
    expect((await store.loadContext(sessionId, state.currentBranchId)).map(textOf)).toEqual(['seed'])

    // Host observes A was not committed and resends on a fresh session handle.
    const reopenedCoordinator = new WriteCoordinator({ store })
    const reopened = makeAgent(store, reopenedCoordinator, sessionId, { resume: sessionId })
    injectProvider(reopened, textProvider())
    await drain(reopened, 'unconfirmed instruction')

    const finalState = await store.loadSession(sessionId)
    if (!finalState) throw new Error('final session missing')
    expect((await store.loadContext(sessionId, finalState.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)).toEqual(['seed', 'unconfirmed instruction'])
    expect(await coordinator.query(sessionId, failedOperationId)).toBeNull()
  })

  it('restores pre-input history after an explicit fencing rejection and survives auth recovery', async () => {
    const sessionId = 'p1-fencing-input'
    const auth = { ownerId: 'executor', epoch: 1 }
    const store = new InMemorySessionStore({ fencing: { initialAuth: auth } })
    const coordinator = new WriteCoordinator({ store, fencing: { identity: auth } })
    await seedUserMessage(sessionId, coordinator, 'seed')
    store.expireAuthorization()

    let modelCalls = 0
    const agent = makeAgent(store, coordinator, sessionId, { resume: sessionId })
    injectProvider(agent, textProvider(() => { modelCalls++ }))

    await expect(drain(agent, 'blocked by lease')).rejects.toThrow(WriteNotAuthorizedError)
    expect(modelCalls).toBe(0)
    const rejectedState = await store.loadSession(sessionId)
    if (!rejectedState) throw new Error('session missing')
    expect((await store.loadContext(sessionId, rejectedState.currentBranchId)).map(textOf)).toEqual(['seed'])

    store.refreshAuthorization(auth)
    await agent.close()
    const afterCloseState = await store.loadSession(sessionId)
    if (!afterCloseState) throw new Error('session missing')
    expect((await store.loadContext(sessionId, afterCloseState.currentBranchId)).map(textOf)).toEqual(['seed'])

    // Same Agent instance must also have rolled back currentEngine messages.
    await drain(agent, 'blocked by lease')
    const finalState = await store.loadSession(sessionId)
    if (!finalState) throw new Error('final session missing')
    expect((await store.loadContext(sessionId, finalState.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)).toEqual(['seed', 'blocked by lease'])
    expect(modelCalls).toBe(1)
  })

  it('revises an early-persisted image to the stripped placeholder so resume never resends it', async () => {
    const sessionId = 'p2-stripped-image'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const firstRequests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId, {
      apiType: 'openai-completions',
      maxRequestBodyBytes: 1024,
      snapshotEngine: { track: async () => 'strip-hash' } as unknown as SnapshotEngine,
    })
    injectProvider(agent, {
      apiType: 'openai-completions',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        firstRequests.push(params.messages)
        yield { type: 'text', index: 0, delta: 'answer' }
        yield { type: 'done', index: -1 }
      },
    })
    const imageInput: ContentBlockParam[] = [
      { type: 'text', text: 'look at this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5000) } },
    ]

    const firstEvents = await drain(agent, imageInput)
    const userEvent = requireSingleUserEvent(firstEvents)
    expect(firstEvents.some((event) => event.type === 'system' && event.subtype === 'warning')).toBe(true)
    expect(firstRequests).toHaveLength(1)
    expect(hasImage(firstRequests[0]!)).toBe(false)

    const firstState = await store.loadSession(sessionId)
    if (!firstState) throw new Error('first state missing')
    const persistedUser = (await store.loadContext(sessionId, firstState.currentBranchId))
      .find((message) => message.id === userEvent.uuid)
    if (!persistedUser) throw new Error('persisted user missing')
    expect(hasImage([persistedUser])).toBe(false)
    expect(textOf(persistedUser)).toContain('removed to fit request size limit')
    expect(persistedUser.timestamp).toBe(userEvent.timestamp)
    expect(persistedUser._snapshot).toEqual({ beforeHash: 'strip-hash' })

    // Resume with the default (large) body limit: the removed image must not reappear.
    const resumeRequests: NormalizedMessageParam[][] = []
    const resumed = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
      apiType: 'openai-completions',
    })
    injectProvider(resumed, {
      apiType: 'openai-completions',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        resumeRequests.push(params.messages)
        yield { type: 'text', index: 0, delta: 'continued' }
        yield { type: 'done', index: -1 }
      },
    })
    await drain(resumed, 'continue')

    expect(resumeRequests).toHaveLength(1)
    expect(hasImage(resumeRequests[0]!)).toBe(false)
    expect(JSON.stringify(resumeRequests[0])).toContain('removed to fit request size limit')

    const finalState = await store.loadSession(sessionId)
    if (!finalState) throw new Error('final state missing')
    const finalContext = await store.loadContext(sessionId, finalState.currentBranchId)
    expect(finalContext.filter((message) => message.id === userEvent.uuid)).toHaveLength(1)
    const branch = finalState.branches.find((item) => item.branchId === finalState.currentBranchId)!
    const effectiveRecords = await store.loadRecords(sessionId, branch.effective)
    expect(effectiveRecords.filter((record) => record?.messageId === userEvent.uuid)).toHaveLength(1)
  })
})

class GatedFirstRetryCoordinator extends WriteCoordinator {
  readonly attempts: PreparedOperation[] = []
  readonly entered: Promise<void>
  private readonly gate: Promise<void>
  private signalEntered!: () => void
  private releaseGate!: () => void

  constructor(store: InMemorySessionStore) {
    super({ store })
    this.entered = new Promise((resolve) => { this.signalEntered = resolve })
    this.gate = new Promise((resolve) => { this.releaseGate = resolve })
  }

  release(): void {
    this.releaseGate()
  }

  override async retry(sessionId: string, prepared: PreparedOperation): Promise<OperationReceipt> {
    this.attempts.push(prepared)
    if (this.attempts.length === 1) {
      this.signalEntered()
      await this.gate
      throw new CoordinatorUnknownError(sessionId, prepared, new Error('released into pre-write failure'))
    }
    return super.retry(sessionId, prepared)
  }
}

function findToolResultContent(messages: NormalizedMessageParam[]): string | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_result' && typeof block.content === 'string') return block.content
    }
  }
  return undefined
}

describe('review round 3 regressions (issue #195)', () => {
  it('persists the image-strip revision before model streaming so lease loss and resume never resend the image', async () => {
    const sessionId = 'p2-strip-lease-loss'
    const authA = { ownerId: 'executor-a', epoch: 1 }
    const authB = { ownerId: 'executor-b', epoch: 2 }
    const store = new InMemorySessionStore({ fencing: { initialAuth: authA } })
    const coordinatorA = new WriteCoordinator({ store, fencing: { identity: authA } })
    const firstRequests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinatorA, sessionId, {
      apiType: 'openai-completions',
      maxRequestBodyBytes: 1024,
    })
    let firstStream = true
    injectProvider(agent, {
      apiType: 'openai-completions',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        firstRequests.push(params.messages)
        if (firstStream) {
          firstStream = false
          yield { type: 'text', index: 0, delta: 'partial output' }
          store.expireAuthorization()
          throw new Error('lease expired during stream')
        }
        yield { type: 'text', index: 0, delta: 'should not be reached in first query' }
        yield { type: 'done', index: -1 }
      },
    })
    const imageInput: ContentBlockParam[] = [
      { type: 'text', text: 'inspect before lease loss' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(5000) } },
    ]

    const events: SDKMessage[] = []
    let failure: unknown
    try {
      for await (const event of agent.query(imageInput)) events.push(event)
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(WriteNotAuthorizedError)
    const stripWarning = events.find((event) =>
      event.type === 'system' && event.subtype === 'warning' && event.imageStripMessageIds?.length,
    )
    expect(stripWarning).toBeDefined()
    expect(firstRequests).toHaveLength(1)
    expect(hasImage(firstRequests[0]!)).toBe(false)

    const persisted = await store.loadSession(sessionId)
    if (!persisted) throw new Error('persisted session missing')
    const persistedContext = await store.loadContext(sessionId, persisted.currentBranchId)
    expect(persistedContext).toHaveLength(1)
    expect(hasImage(persistedContext)).toBe(false)
    expect(textOf(persistedContext[0]!)).toContain('removed to fit request size limit')

    // New lease, default request-size limit, resume and continue.
    store.refreshAuthorization(authB)
    const resumed = makeAgent(store, new WriteCoordinator({ store, fencing: { identity: authB } }), sessionId, {
      resume: sessionId,
      apiType: 'openai-completions',
    })
    const resumeRequests: NormalizedMessageParam[][] = []
    injectProvider(resumed, {
      apiType: 'openai-completions',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(params: CreateMessageParams): AsyncGenerator<StreamChunk> {
        resumeRequests.push(params.messages)
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    })
    await drain(resumed, 'continue')
    expect(resumeRequests).toHaveLength(1)
    expect(hasImage(resumeRequests[0]!)).toBe(false)
  })

  it('never writes engine context-pruned tool placeholders back into committed history', async () => {
    const sessionId = 'prune-no-revision'
    const longOutput = 'X'.repeat(20_001)
    const bigTool: ToolDefinition = {
      name: 'big-output-tool',
      description: 'returns a large payload',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        return { type: 'tool_result', tool_use_id: '', content: longOutput }
      },
    }
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId, { customTools: [bigTool] })
    let call = 0
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (call++ === 0) {
          yield { type: 'tool_use', index: 0, id: 'tu_big', name: 'big-output-tool', input: '{}' }
        } else {
          yield { type: 'text', index: 0, delta: 'done' }
        }
        yield { type: 'done', index: -1 }
      },
    })

    for (let queryNumber = 1; queryNumber <= 5; queryNumber++) {
      await drain(agent, `round ${queryNumber}`)
    }

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    const history = await store.loadHistory(sessionId, state.currentBranchId)
    expect(findToolResultContent(context)).toBe(longOutput)
    expect(history.records.some((record) => findToolResultContent([record.message]) === longOutput)).toBe(true)
    expect(history.records.some((record) => JSON.stringify(record.message).includes('[Old tool result content cleared]'))).toBe(false)
  })

  it('does not persist caller mutations of getMessageHistory objects during close()', async () => {
    const sessionId = 'caller-mutation-no-revision'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider())
    await drain(agent, 'original committed instruction')

    const exposed = await agent.getMessageHistory()
    const exposedUser = exposed.find((message) => message.role === 'user')
    if (!exposedUser) throw new Error('user history missing')
    exposedUser.content = 'mutated by caller after read'
    await agent.close()

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const persistedContext = await store.loadContext(sessionId, state.currentBranchId)
    expect(persistedContext.map(textOf)).toContain('original committed instruction')
    expect(persistedContext.map(textOf)).not.toContain('mutated by caller after read')
  })

  it('serializes close() behind a pending first input checkpoint instead of writing a second operation', async () => {
    const sessionId = 'concurrent-close-early-input'
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')
    const coordinator = new GatedFirstRetryCoordinator(store)
    let modelCalls = 0
    const agent = makeAgent(store, coordinator, sessionId, { resume: sessionId })
    injectProvider(agent, textProvider(() => { modelCalls++ }))

    const queryRun = drain(agent, 'concurrent input')
    await coordinator.entered
    await agent.interrupt()
    const closeRun = agent.close()
    coordinator.release()

    const [queryResult, closeResult] = await Promise.allSettled([queryRun, closeRun])
    expect(queryResult.status).toBe('rejected')
    expect(closeResult.status).toBe('rejected')
    expect(coordinator.attempts).toHaveLength(1)
    expect(modelCalls).toBe(0)
    const failedOperationId = coordinator.attempts[0]!.operationId
    expect(await coordinator.query(sessionId, failedOperationId)).toBeNull()

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    expect((await store.loadContext(sessionId, state.currentBranchId)).map(textOf)).toEqual(['seed'])

    const reopened = makeAgent(store, new WriteCoordinator({ store }), sessionId, { resume: sessionId })
    injectProvider(reopened, textProvider())
    await drain(reopened, 'concurrent input')
    const finalState = await store.loadSession(sessionId)
    if (!finalState) throw new Error('final state missing')
    expect((await store.loadContext(sessionId, finalState.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)).toEqual(['seed', 'concurrent input'])
    expect(await coordinator.query(sessionId, failedOperationId)).toBeNull()
  })
})

describe('review round 4 regressions (issue #195)', () => {
  it('restores durable history after image-strip revision failure so close never writes compact summaries as messages', async () => {
    const sessionId = 'strip-revise-fail-after-compact'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId, {
      maxSessionQueries: 2,
      maxRequestBodyBytes: 1024,
    })
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(params): Promise<CreateMessageResponse> {
        const text = params.system.includes('conversation summarizer') ? 'SUMMARY_BODY_SENTINEL' : 'plain reply'
        return {
          content: [{ type: 'text', text }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        yield { type: 'text', index: 0, delta: 'plain reply' }
        yield { type: 'done', index: -1 }
      },
    })
    await drain(agent, 'one')
    await drain(agent, 'two')
    const beforeThird = await store.loadSession(sessionId)
    if (!beforeThird) throw new Error('state before third query missing')

    let rejectNextRevise = false
    const originalCommit = store.commit.bind(store)
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (rejectNextRevise && prepared.kind === 'revise') {
        rejectNextRevise = false
        throw new WriteNotAuthorizedError('injected fencing rejection on image revise')
      }
      return originalCommit(sid, prepared, opts)
    }

    const thirdInput: ContentBlockParam[] = [
      { type: 'text', text: 'third query with image' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'D'.repeat(5000) } },
    ]
    let failure: unknown
    try {
      for await (const event of agent.query(thirdInput)) {
        if (event.type === 'compact' && event.phase === 'end') rejectNextRevise = true
      }
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(WriteNotAuthorizedError)

    // The accepted third input was already checkpointed before model work; capture
    // that durable revision after the failed strip revision, before close().
    const revisionAtFailure = (await store.loadSession(sessionId))!.revision
    rejectNextRevise = false
    await agent.close()
    const afterClose = await store.loadSession(sessionId)
    if (!afterClose) throw new Error('state after close missing')
    expect(afterClose.revision).toBe(revisionAtFailure)
    expect(beforeThird.revision).toBeLessThan(revisionAtFailure)
    const persistedContext = await store.loadContext(sessionId, afterClose.currentBranchId)
    expect(persistedContext.map(textOf).join('\n')).not.toContain('SUMMARY_BODY_SENTINEL')
    expect(persistedContext.map(textOf).join('\n')).not.toContain('I understand')
  })

  it('never revises persisted images when persistSession is false on a resumed agent', async () => {
    const sessionId = 'persist-false-no-image-revision'
    const store = new InMemorySessionStore()
    const seedAgent = makeAgent(store, new WriteCoordinator({ store }), sessionId)
    injectProvider(seedAgent, textProvider())
    const seedInput: ContentBlockParam[] = [
      { type: 'text', text: 'seed image prompt' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'E'.repeat(5000) } },
    ]
    await drain(seedAgent, seedInput)
    await seedAgent.close()
    const before = await store.loadSession(sessionId)
    if (!before) throw new Error('seed state missing')
    expect(hasImage(await store.loadContext(sessionId, before.currentBranchId))).toBe(true)

    const resumed = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
      persistSession: false,
      maxRequestBodyBytes: 1024,
    })
    const requests: NormalizedMessageParam[][] = []
    injectProvider(resumed, textProvider((messages) => requests.push(messages)))
    const events = await drain(resumed, 'second with small budget')
    expect(requireSingleUserEvent(events).persisted).toBe(false)
    expect(hasImage(requests[0]!)).toBe(false)

    const after = await store.loadSession(sessionId)
    if (!after) throw new Error('after state missing')
    expect(after.revision).toBe(before.revision)
    expect(hasImage(await store.loadContext(sessionId, after.currentBranchId))).toBe(true)
  })

  it('tracks and persists image stripping inside nested tool_result content before resume', async () => {
    const sessionId = 'nested-tool-image-strip'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const imageTool: ToolDefinition = {
      name: 'image-tool',
      description: 'returns an image tool result',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      async call() {
        return {
          type: 'tool_result',
          tool_use_id: '',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'F'.repeat(5000) } }],
        }
      },
    }
    const agent = makeAgent(store, coordinator, sessionId, { customTools: [imageTool] })
    let call = 0
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(): Promise<CreateMessageResponse> {
        throw new Error('not used')
      },
      async *createMessageStream(): AsyncGenerator<StreamChunk> {
        if (call++ === 0) {
          yield { type: 'tool_use', index: 0, id: 'tu_img', name: 'image-tool', input: '{}' }
        } else {
          yield { type: 'text', index: 0, delta: 'seen' }
        }
        yield { type: 'done', index: -1 }
      },
    })
    await drain(agent, 'run image tool')

    const secondRequests: NormalizedMessageParam[][] = []
    injectProvider(agent, textProvider((messages) => secondRequests.push(messages)))
    await drain(agent, 'strip now', { maxRequestBodyBytes: 1024 })
    expect(secondRequests).toHaveLength(1)
    expect(hasImage(secondRequests[0]!)).toBe(false)

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    expect(hasImage(await store.loadContext(sessionId, state.currentBranchId))).toBe(false)

    const resumedRequests: NormalizedMessageParam[][] = []
    const resumed = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
    })
    injectProvider(resumed, textProvider((messages) => resumedRequests.push(messages)))
    await drain(resumed, 'continue after resume')
    expect(hasImage(resumedRequests[0]!)).toBe(false)
  })

  it('replaces only the stripped image blocks and never unrelated text on the same committed message', async () => {
    const sessionId = 'image-strip-preserves-committed-text'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId, { maxRequestBodyBytes: 1024 })
    injectProvider(agent, textProvider())
    const input: ContentBlockParam[] = [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'G'.repeat(5000) } },
    ]

    for await (const event of agent.query(input)) {
      if (event.type === 'user') {
        const exposed = await agent.getMessageHistory()
        const first = exposed[0]
        if (first && Array.isArray(first.content)) {
          const textBlock = first.content[0]
          if (textBlock?.type === 'text') textBlock.text = 'MUTATED_UNRELATED_TEXT'
        }
      }
    }

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    const persistedUser = context.find((message) => message.role === 'user')
    expect(persistedUser).toBeDefined()
    expect(hasImage(context)).toBe(false)
    expect(textOf(persistedUser!).startsWith('look')).toBe(true)
    expect(textOf(persistedUser!)).not.toContain('MUTATED_UNRELATED_TEXT')
  })
})

function blockFirstCheckpointStoreCommit(store: InMemorySessionStore) {
  let signalEntered!: () => void
  let releaseGate!: () => void
  const entered = new Promise<void>((resolve) => { signalEntered = resolve })
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  const checkpointCommits: PreparedOperation[] = []
  const failure = { shouldFail: false }
  const originalCommit = store.commit.bind(store)
  store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
    if (prepared.kind === 'checkpoint') {
      checkpointCommits.push(prepared)
      if (checkpointCommits.length === 1) {
        signalEntered()
        await gate
        if (failure.shouldFail) throw new WriteNotAuthorizedError('late failure from pending input write')
      }
    }
    return originalCommit(sid, prepared, opts)
  }
  return {
    entered,
    checkpointCommits,
    release(shouldFail: boolean) {
      failure.shouldFail = shouldFail
      releaseGate()
    },
  }
}

describe('close timeout while input checkpoint is pending (issue #195)', () => {
  it.each(['succeeds', 'fails'] as const)('times out close within sessionCloseTimeoutMs and tracks the one operation when later it %s', async (mode) => {
    const sessionId = `close-timeout-${mode}`
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')
    const gate = blockFirstCheckpointStoreCommit(store)
    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
      sessionCloseTimeoutMs: 20,
    })
    let modelCalls = 0
    injectProvider(agent, textProvider(() => { modelCalls++ }))

    const queryRun = drain(agent, 'input that blocks in store.commit')
    queryRun.catch(() => {})
    await gate.entered
    await agent.interrupt()
    let closeGuard: ReturnType<typeof setTimeout> | undefined
    const closeOutcome = await Promise.race([
      agent.close().then(
        () => ({ kind: 'closed' as const, error: undefined as unknown }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      ),
      new Promise<{ kind: 'still-pending'; error: undefined }>((resolve) => {
        closeGuard = setTimeout(() => resolve({ kind: 'still-pending', error: undefined }), 100)
      }),
    ]).finally(() => clearTimeout(closeGuard))
    if (closeOutcome.kind === 'still-pending') {
      gate.release(true)
      await Promise.allSettled([queryRun])
      throw new Error('close() did not honor sessionCloseTimeoutMs')
    }
    const closeError = closeOutcome.error
    expect(closeError).toBeInstanceOf(SessionCloseTimeoutError)
    if (!(closeError instanceof SessionCloseTimeoutError)) throw new Error('expected close timeout')
    const operationId = gate.checkpointCommits[0]!.operationId
    expect(closeError.prepared?.operationId).toBe(operationId)
    expect(modelCalls).toBe(0)
    expect(gate.checkpointCommits).toHaveLength(1)

    gate.release(mode === 'fails')
    await Promise.allSettled([queryRun])
    const completion = await closeError.completion
    expect(completion?.status).toBe(mode === 'succeeds' ? 'committed' : 'failed')
    if (completion?.status === 'committed') expect(completion.receipt?.operationId).toBe(operationId)
    expect(gate.checkpointCommits).toHaveLength(1)

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const texts = (await store.loadContext(sessionId, state.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)
    expect(texts).toEqual(mode === 'succeeds' ? ['seed', 'input that blocks in store.commit'] : ['seed'])
  })

  it('sessionCloseTimeoutMs: 0 returns immediately without waiting for or resubmitting a pending input write', async () => {
    const sessionId = 'close-timeout-zero'
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')
    const gate = blockFirstCheckpointStoreCommit(store)
    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
      sessionCloseTimeoutMs: 0,
    })
    injectProvider(agent, textProvider())
    const queryRun = drain(agent, 'zero timeout input')
    queryRun.catch(() => {})
    await gate.entered
    await agent.interrupt()

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await Promise.race([
        agent.close().then(() => 'closed' as const),
        new Promise<'still-pending'>((resolve) => {
          timer = setTimeout(() => resolve('still-pending'), 50)
        }),
      ])
      expect(outcome).toBe('closed')
      expect(gate.checkpointCommits).toHaveLength(1)
    } finally {
      clearTimeout(timer)
      gate.release(true)
    }
    await expect(queryRun).rejects.toThrow(WriteNotAuthorizedError)
    expect(gate.checkpointCommits).toHaveLength(1)
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    expect((await store.loadContext(sessionId, state.currentBranchId)).map(textOf)).toEqual(['seed'])
  })
})

describe('review round 5 regressions (issue #195)', () => {
  it('reports an interrupted query as error rather than success when abort lands during input persistence', async () => {
    const sessionId = 'abort-during-input-write'
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')
    const gate = blockFirstCheckpointStoreCommit(store)
    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId, { resume: sessionId })
    let modelCalls = 0
    injectProvider(agent, textProvider(() => { modelCalls++ }))

    const queryRun = drain(agent, 'interrupt during write')
    await gate.entered
    await agent.interrupt()
    gate.release(false)
    const events = await queryRun

    const results = events.filter((event) => event.type === 'result')
    expect(results).toHaveLength(1)
    const result = results[0]!
    if (result.type !== 'result') throw new Error('not result')
    expect(result.subtype).not.toBe('success')
    expect(result.is_error).toBe(true)
    expect(result.num_turns).toBe(0)
    expect(result.truncated).not.toBe(true)
    expect(modelCalls).toBe(0)
    const userEvent = requireSingleUserEvent(events)
    expect(userEvent.persisted).toBe(true)
  })

  it('isolates caller reordering and never overwrites a non-image committed block position', async () => {
    const sessionId = 'caller-reorder-content'
    const store = new InMemorySessionStore()
    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId)
    injectProvider(agent, textProvider())
    const input: ContentBlockParam[] = [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'H'.repeat(5000) } },
    ]
    const firstEvents = await drain(agent, input)
    const originalUserId = requireSingleUserEvent(firstEvents).uuid

    const exposed = await agent.getMessageHistory()
    const exposedUser = exposed.find((message) => message.id === originalUserId)
    if (!exposedUser || !Array.isArray(exposedUser.content)) throw new Error('rich user missing')
    exposedUser.content.reverse()

    await drain(agent, 'follow-up', { maxRequestBodyBytes: 1024 })
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    const persistedUser = context.find((message) => message.id === originalUserId)
    if (!persistedUser) throw new Error('persisted original user missing')
    expect(Array.isArray(persistedUser.content) && persistedUser.content[0]?.type === 'text').toBe(true)
    expect(textOf(persistedUser).startsWith('look')).toBe(true)
    expect(hasImage([persistedUser])).toBe(false)

    const resumedRequests: NormalizedMessageParam[][] = []
    const resumed = makeAgent(store, new WriteCoordinator({ store }), sessionId, { resume: sessionId })
    injectProvider(resumed, textProvider((messages) => resumedRequests.push(messages)))
    await drain(resumed, 'continue after resume')
    expect(hasImage(resumedRequests[0]!)).toBe(false)
  })

  it('resyncs from durable store on the next query when strip revision and fallback read both fail once', async () => {
    const sessionId = 'strip-and-read-transient-failure'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider())
    await drain(agent, 'previous round')
    await drain(agent, [
      { type: 'text', text: 'look original' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'I'.repeat(5000) } },
    ] as ContentBlockParam[], { maxRequestBodyBytes: 1024 })

    // Use a fresh second accepted image whose revision fails; make the fallback loadContext fail once.
    const imageInput: ContentBlockParam[] = [
      { type: 'text', text: 'second image look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'J'.repeat(5000) } },
    ]
    let failRevise = false
    let failNextContextRead = false
    const originalCommit = store.commit.bind(store)
    const originalLoadContext = store.loadContext.bind(store)
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (failRevise && prepared.kind === 'revise') {
        failRevise = false
        failNextContextRead = true
        throw new WriteNotAuthorizedError('revise rejected once')
      }
      return originalCommit(sid, prepared, opts)
    }
    store.loadContext = async (sid, branchId) => {
      if (failNextContextRead) {
        failNextContextRead = false
        throw new Error('transient loadContext failure')
      }
      return originalLoadContext(sid, branchId)
    }
    failRevise = true
    await expect(drain(agent, imageInput, { maxRequestBodyBytes: 1024 })).rejects.toThrow(WriteNotAuthorizedError)

    const nextRequests: NormalizedMessageParam[][] = []
    injectProvider(agent, textProvider((messages) => nextRequests.push(messages)))
    await drain(agent, 'continue')
    expect(nextRequests).toHaveLength(1)
    const serializedRequest = JSON.stringify(nextRequests[0])
    expect(serializedRequest.match(/second image look/g)).toHaveLength(1)
    expect(serializedRequest.indexOf('second image look')).toBeLessThan(serializedRequest.indexOf('continue'))

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const persistedUsers = (await store.loadContext(sessionId, state.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)
    expect(persistedUsers.filter((text) => text === 'second image look')).toHaveLength(1)
  })

  it('close timeout reads the prepared handle created after loadSession, not a snapshot from close start', async () => {
    const sessionId = 'close-prepared-after-loadsession'
    const store = new InMemorySessionStore()
    await seedUserMessage(sessionId, new WriteCoordinator({ store }), 'seed')
    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      resume: sessionId,
      sessionCloseTimeoutMs: 30,
    })
    await agent.getMessageHistory() // finish setup's loadSession before arming gates
    injectProvider(agent, textProvider())

    let signalLoadEntered!: () => void
    let releaseLoad!: () => void
    let signalCommitEntered!: () => void
    let releaseCommit!: () => void
    const loadEntered = new Promise<void>((resolve) => { signalLoadEntered = resolve })
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve })
    const commitEntered = new Promise<void>((resolve) => { signalCommitEntered = resolve })
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve })
    let armLoad = true
    let commitCalls = 0
    let commitOperationId = ''
    const originalLoad = store.loadSession.bind(store)
    const originalCommit = store.commit.bind(store)
    store.loadSession = async (sid) => {
      if (armLoad) {
        armLoad = false
        signalLoadEntered()
        await loadGate
      }
      return originalLoad(sid)
    }
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'checkpoint') {
        commitCalls++
        commitOperationId = prepared.operationId
        signalCommitEntered()
        await commitGate
      }
      return originalCommit(sid, prepared, opts)
    }

    const queryRun = drain(agent, 'input after load pause')
    queryRun.catch(() => {})
    await loadEntered
    await agent.interrupt()
    const closeRun = agent.close().then(() => undefined, (error: unknown) => error)
    releaseLoad()
    await commitEntered
    const closeError = await closeRun
    if (!(closeError instanceof SessionCloseTimeoutError)) {
      releaseCommit()
      await Promise.allSettled([queryRun])
      throw new Error('expected close timeout while commit pending')
    }
    expect(closeError.prepared?.operationId).toBe(commitOperationId)
    releaseCommit()
    await Promise.allSettled([queryRun])
    const completion = await closeError.completion
    expect(completion?.status).toBe('committed')
    expect(completion?.prepared?.operationId).toBe(commitOperationId)
    expect(commitCalls).toBe(1)
  })

  it('close tracks an input that is still paused in initial register and never writes a second checkpoint', async () => {
    const sessionId = 'close-during-initial-register'
    const store = new InMemorySessionStore()
    let signalRegisterEntered!: () => void
    let releaseRegister!: () => void
    const registerEntered = new Promise<void>((resolve) => { signalRegisterEntered = resolve })
    const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve })
    let firstRegister = true
    let checkpointCommits = 0
    const originalCommit = store.commit.bind(store)
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'register' && firstRegister) {
        firstRegister = false
        signalRegisterEntered()
        await registerGate
      }
      if (prepared.kind === 'checkpoint') checkpointCommits++
      return originalCommit(sid, prepared, opts)
    }

    const agent = makeAgent(store, new WriteCoordinator({ store }), sessionId, {
      sessionCloseTimeoutMs: 30,
    })
    injectProvider(agent, textProvider())
    const queryRun = drain(agent, 'fresh session input')
    queryRun.catch(() => {})
    await registerEntered
    await agent.interrupt()
    const closeRun = agent.close().then(() => undefined, (error: unknown) => error)

    // Current bug: close resolves immediately while register is still paused.
    let guardTimer: ReturnType<typeof setTimeout> | undefined
    const closeOutcome = await Promise.race([
      closeRun.then((value) => ({ settled: true, value })),
      new Promise<{ settled: false }>((resolve) => {
        guardTimer = setTimeout(() => resolve({ settled: false }), 120)
      }),
    ]).finally(() => clearTimeout(guardTimer))
    releaseRegister()
    await Promise.allSettled([queryRun])

    if (!closeOutcome.settled) throw new Error('close hung after register release')
    expect(closeOutcome.value).toBeInstanceOf(SessionCloseTimeoutError)
    if (!(closeOutcome.value instanceof SessionCloseTimeoutError)) throw new Error('expected close timeout')
    const completion = await closeOutcome.value.completion
    expect(completion?.status).toBe('committed')
    expect(completion?.prepared?.kind).toBe('checkpoint')
    expect(checkpointCommits).toBe(1)
  })
})

describe('review round 6 regressions (issue #195)', () => {
  it('resyncs durable history before manual compact so the accepted instruction stays in context and covers', async () => {
    const sessionId = 'compact-after-failed-resync'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    let summarizeCalls = 0
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, {
      apiType: 'anthropic-messages',
      async createMessage(params): Promise<CreateMessageResponse> {
        if (params.system.includes('conversation summarizer')) {
          summarizeCalls++
          return {
            content: [{ type: 'text', text: `SUMMARY_${summarizeCalls}` }],
            stopReason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
          }
        }
        return {
          content: [{ type: 'text', text: 'plain reply' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
      async *createMessageStream(params): AsyncGenerator<StreamChunk> {
        requests.push(params.messages)
        yield { type: 'text', index: 0, delta: 'reply' }
        yield { type: 'done', index: -1 }
      },
    })

    await drain(agent, 'one')
    await drain(agent, 'two')
    await drain(agent, 'three')

    let failRevise = false
    let failNextContextRead = false
    const originalCommit = store.commit.bind(store)
    const originalLoadContext = store.loadContext.bind(store)
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (failRevise && prepared.kind === 'revise') {
        failRevise = false
        failNextContextRead = true
        throw new WriteNotAuthorizedError('revise rejected once')
      }
      return originalCommit(sid, prepared, opts)
    }
    store.loadContext = async (sid, branchId) => {
      if (failNextContextRead) {
        failNextContextRead = false
        throw new Error('transient loadContext failure')
      }
      return originalLoadContext(sid, branchId)
    }

    failRevise = true
    await expect(drain(agent, [
      { type: 'text', text: 'X_AFTER_THREE' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'K'.repeat(5000) } },
    ] as ContentBlockParam[], { maxRequestBodyBytes: 1024 })).rejects.toThrow(WriteNotAuthorizedError)

    await agent.compact({ protectedQueries: 1 })

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const branch = state.branches.find((item) => item.branchId === state.currentBranchId)!
    const records = await store.loadRecords(sessionId, branch.records)
    const xRecord = records.find((record) => record && textOf(record.message).startsWith('X_AFTER_THREE'))
    if (!xRecord) throw new Error('X record missing')
    const covers = branch.context.segments.flatMap((segment) =>
      segment.kind === 'summary' ? segment.covers.recordIds : [])
    expect(covers).not.toContain(xRecord.recordId)

    const persistedUsers = (await store.loadContext(sessionId, state.currentBranchId))
      .filter((message) => message.role === 'user')
      .map(textOf)
    expect(persistedUsers.filter((text) => text.startsWith('X_AFTER_THREE'))).toHaveLength(1)

    const resumedRequests: NormalizedMessageParam[][] = []
    const resumed = makeAgent(store, new WriteCoordinator({ store }), sessionId, { resume: sessionId })
    injectProvider(resumed, textProvider((messages) => resumedRequests.push(messages)))
    await drain(resumed, 'continue')
    const serialized = JSON.stringify(resumedRequests[0])
    expect(serialized.match(/X_AFTER_THREE/g)).toHaveLength(1)
    const xMessageIndex = resumedRequests[0]!.findIndex((message) => textOf(message).includes('X_AFTER_THREE'))
    expect(xMessageIndex).toBeGreaterThanOrEqual(0)
    const targetContent = resumedRequests[0]![xMessageIndex]!.content
    expect(Array.isArray(targetContent)).toBe(true)
    if (Array.isArray(targetContent)) {
      const xBlockIndex = targetContent.findIndex((block) => block.type === 'text' && block.text.includes('X_AFTER_THREE'))
      const continueBlockIndex = targetContent.findIndex((block) => block.type === 'text' && block.text.trim() === 'continue')
      expect(xBlockIndex).toBeGreaterThanOrEqual(0)
      expect(continueBlockIndex).toBeGreaterThan(xBlockIndex)
    }
  })

  it('accepts an unknown revise once its original receipt confirms it committed, avoiding later conflicts', async () => {
    const sessionId = 'unknown-revise-committed'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId)
    const requests: NormalizedMessageParam[][] = []
    injectProvider(agent, textProvider((messages) => requests.push(messages)))
    await drain(agent, 'first round')

    let failUnknownOnce = true
    const originalCommit = store.commit.bind(store)
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'revise' && failUnknownOnce) {
        failUnknownOnce = false
        const receipt = await originalCommit(sid, prepared, opts)
        // Simulate losing the commit response after durable success.
        throw new Error(`connection lost after committing ${receipt.operationId}`)
      }
      return originalCommit(sid, prepared, opts)
    }

    let unknownError: unknown
    try {
      await drain(agent, [
        { type: 'text', text: 'look image' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'L'.repeat(5000) } },
      ] as ContentBlockParam[], { maxRequestBodyBytes: 1024 })
    } catch (error) {
      unknownError = error
    }
    expect(unknownError).toBeInstanceOf(CoordinatorUnknownError)
    if (!(unknownError instanceof CoordinatorUnknownError)) throw new Error('expected unknown error')
    const confirmed = await coordinator.query(sessionId, unknownError.prepared.operationId)
    expect(confirmed?.kind).toBe('revise')
    const retried = await coordinator.retry(sessionId, unknownError.prepared)
    expect(retried.operationId).toBe(unknownError.prepared.operationId)

    await drain(agent, 'continue one')
    await drain(agent, 'continue two')
    await agent.close()
    for (const request of requests.slice(-2)) {
      expect(JSON.stringify(request).match(/look image/g)).toHaveLength(1)
    }

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.filter((message) => textOf(message).startsWith('look image'))).toHaveLength(1)
    expect(hasImage(context)).toBe(false)
  })

  it('does not let host mutation of warning imageStripChanges alter the provider request or history', async () => {
    const sessionId = 'warning-replacement-isolation'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId, { maxRequestBodyBytes: 1024 })
    injectProvider(agent, textProvider((messages) => requests.push(messages)))

    for await (const event of agent.query([
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'M'.repeat(5000) } },
    ] as ContentBlockParam[])) {
      if (event.type === 'system' && event.subtype === 'warning' && event.imageStripChanges?.length) {
        const replacement = event.imageStripChanges[0]!.replacement
        replacement.text = 'HOST_MUTATED_PLACEHOLDER'
      }
    }

    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0])).not.toContain('HOST_MUTATED_PLACEHOLDER')
    expect(JSON.stringify(requests[0])).toContain('removed to fit request size limit')
    const exposed = await agent.getMessageHistory()
    expect(JSON.stringify(exposed)).not.toContain('HOST_MUTATED_PLACEHOLDER')
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const persisted = await store.loadContext(sessionId, state.currentBranchId)
    expect(JSON.stringify(persisted)).not.toContain('HOST_MUTATED_PLACEHOLDER')
  })
})

describe('review round 7 regressions (issue #195)', () => {
  function capableProvider(requests: NormalizedMessageParam[][]) {
    return {
      apiType: 'anthropic-messages' as const,
      async createMessage(): Promise<CreateMessageResponse> {
        return {
          content: [{ type: 'text', text: 'ROUND7_SUMMARY' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
      async *createMessageStream(params: { messages: NormalizedMessageParam[] }): AsyncGenerator<StreamChunk> {
        requests.push(params.messages)
        yield { type: 'text', index: 0, delta: 'ok' }
        yield { type: 'done', index: -1 }
      },
    }
  }

  async function runAfterUnknownEarlyCheckpoint(
    sessionId: string,
    failBeforeCommit: boolean,
    hostRetry: boolean,
    nextAction: 'query' | 'compact' | 'close',
  ): Promise<void> {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, capableProvider(requests))
    await drain(agent, 'existing round')

    const originalCommit = store.commit.bind(store)
    let failCheckpoint = true
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'checkpoint' && failCheckpoint) {
        failCheckpoint = false
        if (failBeforeCommit) throw new Error('connection lost before commit')
        await originalCommit(sid, prepared, opts)
        throw new Error('ack lost after commit')
      }
      return originalCommit(sid, prepared, opts)
    }

    let unknown: unknown
    try {
      await drain(agent, 'EARLY_UNKNOWN_X')
    } catch (error) {
      unknown = error
    }
    expect(unknown).toBeInstanceOf(CoordinatorUnknownError)
    if (!(unknown instanceof CoordinatorUnknownError)) throw new Error('expected unknown error')
    store.commit = originalCommit

    const queried = await coordinator.query(sessionId, unknown.prepared.operationId)
    if (failBeforeCommit) expect(queried).toBeNull()
    else expect(queried).toMatchObject({ kind: 'checkpoint' })
    if (hostRetry) {
      await coordinator.retry(sessionId, unknown.prepared)
    }

    if (nextAction === 'query') {
      await drain(agent, '继续')
    } else if (nextAction === 'compact') {
      await agent.compact({ protectedQueries: 1 })
      await drain(agent, '继续 after compact')
    }
    await agent.close()

    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    const xCount = context.filter((message) => textOf(message).includes('EARLY_UNKNOWN_X')).length
    const expectedX = failBeforeCommit && !hostRetry ? 0 : 1
    expect(xCount).toBe(expectedX)
    if (nextAction === 'query' && expectedX === 1) {
      const lastRequest = JSON.stringify(requests.at(-1))
      expect(lastRequest.match(/EARLY_UNKNOWN_X/g)).toHaveLength(1)
    }
  }

  it('continues the same Agent after commit-then-lost-ACK early checkpoint is host-confirmed, for query/compact/close', async () => {
    await runAfterUnknownEarlyCheckpoint('early-ack-lost-query', false, false, 'query')
    await runAfterUnknownEarlyCheckpoint('early-ack-lost-compact', false, false, 'compact')
    await runAfterUnknownEarlyCheckpoint('early-ack-lost-close', false, false, 'close')
  })

  it('continues the same Agent after pre-commit disconnect when the host retries the original prepared operation', async () => {
    await runAfterUnknownEarlyCheckpoint('early-retry-query', true, true, 'query')
    await runAfterUnknownEarlyCheckpoint('early-retry-compact', true, true, 'compact')
    await runAfterUnknownEarlyCheckpoint('early-retry-close', true, true, 'close')
  })

  it('preserves rollback without implicitly resending an early unknown input that the host never retries', async () => {
    await runAfterUnknownEarlyCheckpoint('early-never-retried', true, false, 'query')
  })

  it('rechecks a revise unknown whose first query returned null after the host later retries it', async () => {
    for (const nextAction of ['query', 'compact', 'close'] as const) {
      const sessionId = `revise-null-then-retry-${nextAction}`
      const store = new InMemorySessionStore()
      const coordinator = new WriteCoordinator({ store })
      const requests: NormalizedMessageParam[][] = []
      const agent = makeAgent(store, coordinator, sessionId)
      injectProvider(agent, capableProvider(requests))
      await drain(agent, 'seed round')

      const originalCommit = store.commit.bind(store)
      let failRevise = true
      store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
        if (prepared.kind === 'revise' && failRevise) {
          failRevise = false
          throw new Error('disconnect before revise commit')
        }
        return originalCommit(sid, prepared, opts)
      }
      let unknown: unknown
      try {
        await drain(agent, [
          { type: 'text', text: 'REVISE_RETRY_LOOK' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'O'.repeat(5000) } },
        ] as ContentBlockParam[], { maxRequestBodyBytes: 1024 })
      } catch (error) {
        unknown = error
      }
      expect(unknown).toBeInstanceOf(CoordinatorUnknownError)
      if (!(unknown instanceof CoordinatorUnknownError)) throw new Error('expected unknown error')
      store.commit = originalCommit
      expect(await coordinator.query(sessionId, unknown.prepared.operationId)).toBeNull()
      await coordinator.retry(sessionId, unknown.prepared)

      if (nextAction === 'query') {
        await drain(agent, '继续')
      } else if (nextAction === 'compact') {
        await agent.compact({ protectedQueries: 1 })
      }
      await agent.close()

      const state = await store.loadSession(sessionId)
      if (!state) throw new Error('state missing')
      const context = await store.loadContext(sessionId, state.currentBranchId)
      expect(context.filter((message) => textOf(message).includes('REVISE_RETRY_LOOK'))).toHaveLength(1)
      expect(hasImage(context)).toBe(false)
    }
  })

  it('resyncs and persists correctly when close() follows unknown revise commit plus one failed loadContext read', async () => {
    const sessionId = 'unknown-revise-read-fail-close'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, capableProvider([]))
    await drain(agent, 'seed')

    const originalCommit = store.commit.bind(store)
    const originalLoadContext = store.loadContext.bind(store)
    let commitThenDropAck = true
    let failNextContext = false
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'revise' && commitThenDropAck) {
        commitThenDropAck = false
        await originalCommit(sid, prepared, opts)
        failNextContext = true
        throw new Error('ack lost after revise commit')
      }
      return originalCommit(sid, prepared, opts)
    }
    store.loadContext = async (sid, branchId) => {
      if (failNextContext) {
        failNextContext = false
        throw new Error('immediate read failed')
      }
      return originalLoadContext(sid, branchId)
    }

    await expect(drain(agent, [
      { type: 'text', text: 'LOOK_BEFORE_CLOSE' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'N'.repeat(5000) } },
    ] as ContentBlockParam[], { maxRequestBodyBytes: 1024 })).rejects.toThrow(CoordinatorUnknownError)
    store.loadContext = originalLoadContext

    await agent.close()
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.filter((message) => textOf(message).includes('LOOK_BEFORE_CLOSE'))).toHaveLength(1)
    expect(hasImage(context)).toBe(false)
  })
})

describe('review round 8 regressions (issue #195)', () => {
  it('keeps restored context and invalidates old engine even when the final sync read fails once', async () => {
    const sessionId = 'resync-third-read-fails'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const summaryInputs: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, {
      apiType: 'anthropic-messages' as const,
      async createMessage(params): Promise<CreateMessageResponse> {
        if (params.system.includes('conversation summarizer')) {
          summaryInputs.push(params.messages)
          return {
            content: [{ type: 'text', text: 'R8_SUMMARY' }],
            stopReason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
          }
        }
        return {
          content: [{ type: 'text', text: 'plain' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
      async *createMessageStream(params): AsyncGenerator<StreamChunk> {
        if (params.system.includes('conversation summarizer')) {
          summaryInputs.push(params.messages)
          yield { type: 'text', index: 0, delta: 'R8_SUMMARY' }
        } else {
          requests.push(params.messages)
          yield { type: 'text', index: 0, delta: 'ok' }
        }
        yield { type: 'done', index: -1 }
      },
    })
    await drain(agent, 'one')
    await drain(agent, 'two')
    await drain(agent, 'three')

    const originalCommit = store.commit.bind(store)
    let loseCheckpointAck = true
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'checkpoint' && loseCheckpointAck) {
        loseCheckpointAck = false
        await originalCommit(sid, prepared, opts)
        throw new Error('ack lost after input checkpoint commit')
      }
      return originalCommit(sid, prepared, opts)
    }
    await expect(drain(agent, 'CONFIRMED_X_ROUND8')).rejects.toThrow(CoordinatorUnknownError)
    store.commit = originalCommit

    const originalLoadSession = store.loadSession.bind(store)
    let readCount = 0
    let failThirdRead = true
    store.loadSession = async (sid) => {
      if (failThirdRead) {
        readCount++
        if (readCount === 3) {
          failThirdRead = false
          throw new Error('transient failure on third loadSession during resync')
        }
      }
      return originalLoadSession(sid)
    }

    await expect(drain(agent, 'first attempt continues')).rejects.toThrow('third loadSession')
    store.loadSession = originalLoadSession

    await drain(agent, 'second attempt continues')
    const lastRequest = requests.at(-1)!
    const joined = JSON.stringify(lastRequest)
    expect(joined.match(/CONFIRMED_X_ROUND8/g)).toHaveLength(1)
    expect(joined.indexOf('CONFIRMED_X_ROUND8')).toBeLessThan(joined.lastIndexOf('second attempt continues'))

    await agent.compact({ protectedQueries: 0 })
    expect(JSON.stringify(summaryInputs)).toContain('CONFIRMED_X_ROUND8')
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.some((message) => textOf(message).includes('R8_SUMMARY'))).toBe(true)
  })

  it('allows a fresh query or close after an initial register failed before commit and host abandons it', async () => {
    for (const action of ['close', 'query'] as const) {
      const sessionId = `initial-register-abandoned-${action}`
      const store = new InMemorySessionStore()
      const coordinator = new WriteCoordinator({ store })
      const requests: NormalizedMessageParam[][] = []
      const agent = makeAgent(store, coordinator, sessionId)
      injectProvider(agent, textProvider((messages) => requests.push(messages)))

      const originalCommit = store.commit.bind(store)
      let registerAttempts = 0
      let failRegister = true
      store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
        if (prepared.kind === 'register') {
          registerAttempts++
          if (failRegister) {
            failRegister = false
            throw new Error('connection lost before register commit')
          }
        }
        return originalCommit(sid, prepared, opts)
      }

      let unknown: unknown
      try {
        await drain(agent, 'ABANDONED_FIRST_INPUT')
      } catch (error) {
        unknown = error
      }
      expect(unknown).toBeInstanceOf(CoordinatorUnknownError)
      if (!(unknown instanceof CoordinatorUnknownError)) throw new Error('expected unknown error')
      expect(registerAttempts).toBe(1)
      expect(await coordinator.query(sessionId, unknown.prepared.operationId)).toBeNull()

      if (action === 'close') {
        await agent.close()
        expect(registerAttempts).toBe(1)
      }

      await drain(agent, 'FRESH_NEW_INPUT')
      expect(registerAttempts).toBe(2)
      expect(requests).toHaveLength(1)
      const sent = JSON.stringify(requests[0])
      expect(sent).toContain('FRESH_NEW_INPUT')
      expect(sent).not.toContain('ABANDONED_FIRST_INPUT')
      const state = await store.loadSession(sessionId)
      if (!state) throw new Error('state missing')
      const context = await store.loadContext(sessionId, state.currentBranchId)
      expect(context.some((message) => textOf(message).includes('ABANDONED_FIRST_INPUT'))).toBe(false)
      expect(context.filter((message) => textOf(message).includes('FRESH_NEW_INPUT'))).toHaveLength(1)
    }
  })

  it('stops querying stale uncommitted unknown handles once their CAS premise revision has passed', async () => {
    const sessionId = 'stale-unknown-handle-pruning'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider(() => {}))
    await drain(agent, 'base')

    const originalCommit = store.commit.bind(store)
    let failOnce = true
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (prepared.kind === 'checkpoint' && failOnce) {
        failOnce = false
        throw new Error('disconnect before checkpoint')
      }
      return originalCommit(sid, prepared, opts)
    }
    let unknown: unknown
    try {
      await drain(agent, 'never committed unknown')
    } catch (error) {
      unknown = error
    }
    if (!(unknown instanceof CoordinatorUnknownError)) throw new Error('expected unknown error')
    store.commit = originalCommit
    const trackedId = unknown.prepared.operationId

    let trackedQueries = 0
    const originalQueryOperation = store.queryOperation.bind(store)
    store.queryOperation = async (sid, operationId) => {
      if (operationId === trackedId) trackedQueries++
      return originalQueryOperation(sid, operationId)
    }

    await drain(agent, 'normal step 1')
    await drain(agent, 'normal step 2')
    const queriesAfterPrune = trackedQueries
    expect(queriesAfterPrune).toBeGreaterThan(0)
    await drain(agent, 'normal step 3')
    expect(trackedQueries).toBe(queriesAfterPrune)
  })
})

describe('review round 9 regressions (issue #195)', () => {
  it('recovers when the delayed original write commits between the null receipt query and state read', async () => {
    for (const kind of ['checkpoint', 'revise'] as const) {
      const sessionId = `delayed-original-commit-${kind}`
      const store = new InMemorySessionStore()
      const coordinator = new WriteCoordinator({ store })
      const requests: NormalizedMessageParam[][] = []
      const agent = makeAgent(store, coordinator, sessionId)
      injectProvider(agent, textProvider((messages) => requests.push(messages)))
      await drain(agent, 'seed round')

      const originalCommit = store.commit.bind(store)
      let deferredCommit: (() => Promise<unknown>) | undefined
      store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
        const target = kind === 'checkpoint' ? prepared.kind === 'checkpoint' && deferredCommit === undefined && requests.length > 0 : prepared.kind === 'revise'
        if (target) {
          const captured = () => originalCommit(sid, prepared, opts)
          deferredCommit = captured
          // Hold the real commit; report an unknown transport failure first.
          throw new Error('transport timeout; commit will be delivered late')
        }
        return originalCommit(sid, prepared, opts)
      }

      const input = kind === 'checkpoint'
        ? 'DELAYED_X_CHECKPOINT'
        : [
            { type: 'text', text: 'DELAYED_X_REVISE' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'P'.repeat(5000) } },
          ] as ContentBlockParam[]
      await expect(drain(
        agent,
        input,
        kind === 'revise' ? { maxRequestBodyBytes: 1024 } : undefined,
      )).rejects.toThrow(CoordinatorUnknownError)
      store.commit = originalCommit
      expect(deferredCommit).toBeDefined()

      // Deliver the held original commit right inside the state read that follows
      // the first not-committed receipt check of the next query.
      const originalLoadSession = store.loadSession.bind(store)
      let commitDuringStateRead = true
      store.loadSession = async (sid) => {
        if (commitDuringStateRead && deferredCommit) {
          commitDuringStateRead = false
          await deferredCommit()
        }
        return originalLoadSession(sid)
      }

      await drain(agent, 'continue after delayed commit')
      store.loadSession = originalLoadSession
      await agent.close()

      const needle = kind === 'checkpoint' ? 'DELAYED_X_CHECKPOINT' : 'DELAYED_X_REVISE'
      const sent = JSON.stringify(requests.at(-1))
      expect(sent.match(new RegExp(needle, 'g'))).toHaveLength(1)
      const state = await store.loadSession(sessionId)
      if (!state) throw new Error('state missing')
      const context = await store.loadContext(sessionId, state.currentBranchId)
      expect(context.filter((message) => textOf(message).includes(needle))).toHaveLength(1)
      if (kind === 'revise') expect(hasImage(context)).toBe(false)
    }
  })
})

describe('review round 10 regressions (issue #195)', () => {
  it('does not treat a versionless register receipt as proof of another writer revision', async () => {
    const sessionId = 'shared-session-register-conflict'
    const store = new InMemorySessionStore()
    const coordinatorA = new WriteCoordinator({ store })
    const coordinatorB = new WriteCoordinator({ store })
    const requestsA: NormalizedMessageParam[][] = []
    const requestsB: NormalizedMessageParam[][] = []
    const agentA = makeAgent(store, coordinatorA, sessionId)
    const agentB = makeAgent(store, coordinatorB, sessionId)
    injectProvider(agentA, textProvider((messages) => requestsA.push(messages)))
    injectProvider(agentB, textProvider((messages) => requestsB.push(messages)))

    const originalCommit = store.commit.bind(store)
    let holdRegisterA = true
    let deferredRegisterA: (() => Promise<unknown>) | undefined
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (holdRegisterA && prepared.kind === 'register') {
        holdRegisterA = false
        deferredRegisterA = () => originalCommit(sid, prepared, opts)
        throw new Error('register A timed out before commit')
      }
      return originalCommit(sid, prepared, opts)
    }
    await expect(drain(agentA, 'A_ABANDONED_INPUT')).rejects.toThrow(CoordinatorUnknownError)

    await drain(agentB, 'B_COMMITTED_INPUT')
    const stateAfterB = await store.loadSession(sessionId)
    expect(stateAfterB?.revision).toBe(2)

    store.commit = originalCommit
    const originalLoadSession = store.loadSession.bind(store)
    let deliverInsideNextLoad = true
    store.loadSession = async (sid) => {
      if (deliverInsideNextLoad && deferredRegisterA) {
        deliverInsideNextLoad = false
        await deferredRegisterA()
      }
      return originalLoadSession(sid)
    }

    await expect(drain(agentA, 'A_NEXT_MUST_CONFLICT')).rejects.toThrow(/Session conflict/)
    store.loadSession = originalLoadSession

    expect(requestsA).toHaveLength(0)
    const after = await store.loadSession(sessionId)
    expect(after?.revision).toBe(2)
    const context = await store.loadContext(sessionId, after!.currentBranchId)
    expect(context.some((message) => textOf(message).includes('B_COMMITTED_INPUT'))).toBe(true)
    expect(context.some((message) => textOf(message).includes('A_NEXT_MUST_CONFLICT'))).toBe(false)
  })

  it('still recovers a delayed register normally when no other writer advanced the session', async () => {
    const sessionId = 'solo-register-delayed-recovery'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider((messages) => requests.push(messages)))

    const originalCommit = store.commit.bind(store)
    let holdRegister = true
    let deferredRegister: (() => Promise<unknown>) | undefined
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (holdRegister && prepared.kind === 'register') {
        holdRegister = false
        deferredRegister = () => originalCommit(sid, prepared, opts)
        throw new Error('register timed out before commit')
      }
      return originalCommit(sid, prepared, opts)
    }
    await expect(drain(agent, 'LOST_FIRST_INPUT')).rejects.toThrow(CoordinatorUnknownError)
    store.commit = originalCommit

    const originalLoadSession = store.loadSession.bind(store)
    let deliverInsideNextLoad = true
    store.loadSession = async (sid) => {
      if (deliverInsideNextLoad && deferredRegister) {
        deliverInsideNextLoad = false
        await deferredRegister()
      }
      return originalLoadSession(sid)
    }

    await drain(agent, 'FRESH_SOLO_INPUT')
    expect(requests).toHaveLength(1)
    const sent = JSON.stringify(requests[0])
    expect(sent).toContain('FRESH_SOLO_INPUT')
    expect(sent).not.toContain('LOST_FIRST_INPUT')
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.filter((message) => textOf(message).includes('FRESH_SOLO_INPUT'))).toHaveLength(1)
  })
})

describe('review round 11 regressions (issue #195)', () => {
  it('lets a versioned input receipt advance context after a delayed versionless register also completed', async () => {
    const sessionId = 'late-register-then-checkpoint-unknown'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider((messages) => requests.push(messages)))

    const originalCommit = store.commit.bind(store)
    let holdRegister = true
    let deferredRegister: (() => Promise<unknown>) | undefined
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (holdRegister && prepared.kind === 'register') {
        holdRegister = false
        deferredRegister = () => originalCommit(sid, prepared, opts)
        throw new Error('initial register disconnected before commit')
      }
      return originalCommit(sid, prepared, opts)
    }
    await expect(drain(agent, 'ROLLED_BACK_INPUT_X')).rejects.toThrow(CoordinatorUnknownError)

    // Deliver the delayed register during query(Y)'s first loadSession (after
    // its receipt check returned null, at still-revision 0).
    const originalLoadSession = store.loadSession.bind(store)
    let deliverRegisterOnLoad = true
    store.loadSession = async (sid) => {
      if (deliverRegisterOnLoad && deferredRegister) {
        deliverRegisterOnLoad = false
        await deferredRegister()
      }
      return originalLoadSession(sid)
    }

    // Then Y's own checkpoint commits to rev1, but its ACK is lost.
    let dropYAck = true
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (dropYAck && prepared.kind === 'checkpoint') {
        dropYAck = false
        await originalCommit(sid, prepared, opts)
        throw new Error('Y checkpoint committed but ack lost')
      }
      return originalCommit(sid, prepared, opts)
    }

    await expect(drain(agent, 'PERSISTED_Y_TEXT')).rejects.toThrow(CoordinatorUnknownError)
    expect(deliverRegisterOnLoad).toBe(false)
    store.commit = originalCommit
    store.loadSession = originalLoadSession

    await drain(agent, 'FOLLOWUP_Z_TEXT')
    await agent.close()

    const sent = JSON.stringify(requests.at(-1))
    expect(sent.match(/PERSISTED_Y_TEXT/g)).toHaveLength(1)
    expect(sent.indexOf('PERSISTED_Y_TEXT')).toBeLessThan(sent.lastIndexOf('FOLLOWUP_Z_TEXT'))
    const state = await store.loadSession(sessionId)
    if (!state) throw new Error('state missing')
    const context = await store.loadContext(sessionId, state.currentBranchId)
    expect(context.filter((message) => textOf(message).includes('PERSISTED_Y_TEXT'))).toHaveLength(1)
  })
})

describe('review round 12 regressions (issue #195)', () => {
  it('loads imported rev0 legacy context after a versionless register receipt is confirmed', async () => {
    const sessionId = 'register-rev0-imported-history'
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const requests: NormalizedMessageParam[][] = []
    const agent = makeAgent(store, coordinator, sessionId)
    injectProvider(agent, textProvider((messages) => requests.push(messages)))

    const originalCommit = store.commit.bind(store)
    let dropRegisterAck = true
    store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
      if (dropRegisterAck && prepared.kind === 'register') {
        dropRegisterAck = false
        await originalCommit(sid, prepared, opts)
        throw new Error('register committed but ack lost')
      }
      return originalCommit(sid, prepared, opts)
    }
    await expect(drain(agent, 'UNPERSISTED_FIRST_PROMPT')).rejects.toThrow(CoordinatorUnknownError)
    store.commit = originalCommit

    const report = await importLegacySession({
      store,
      legacyTodosReader: async () => null,
      legacyReader: async () => ({
        metadata: {
          id: sessionId,
          cwd: '/legacy',
          model: 'legacy-model',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          messageCount: 2,
          // No metadata.revision: legacy import defaults to revision 0.
        },
        messages: [
          { id: 'legacy-u1', role: 'user' as const, content: 'IMPORTED_LEGACY_INSTRUCTION' },
          { id: 'legacy-a1', role: 'assistant' as const, content: 'IMPORTED_LEGACY_REPLY' },
        ],
      }),
    }, sessionId)
    expect(report.status).toBe('imported')

    await drain(agent, 'Y_AFTER_IMPORT')
    await drain(agent, 'Z_AFTER_IMPORT')

    expect(requests).toHaveLength(2)
    for (const request of requests) {
      const serialized = JSON.stringify(request)
      expect(serialized.match(/IMPORTED_LEGACY_INSTRUCTION/g)).toHaveLength(1)
      expect(serialized).toContain('IMPORTED_LEGACY_REPLY')
    }
    expect(JSON.stringify(requests[0])).toContain('Y_AFTER_IMPORT')
    expect(JSON.stringify(requests[1])).toContain('Z_AFTER_IMPORT')
  })

  it('keeps resync required when any read during rev0 legacy history reload fails once', async () => {
    for (const failurePoint of ['loadSession', 'loadContext', 'loadRecords'] as const) {
      const sessionId = `rev0-import-read-failure-${failurePoint}`
      const store = new InMemorySessionStore()
      const coordinator = new WriteCoordinator({ store })
      const requests: NormalizedMessageParam[][] = []
      const agent = makeAgent(store, coordinator, sessionId)
      injectProvider(agent, textProvider((messages) => requests.push(messages)))

      const originalCommit = store.commit.bind(store)
      let dropRegisterAck = true
      store.commit = async (sid, prepared, opts?: CommitEntryOpts) => {
        if (dropRegisterAck && prepared.kind === 'register') {
          dropRegisterAck = false
          await originalCommit(sid, prepared, opts)
          throw new Error('register committed but ack lost')
        }
        return originalCommit(sid, prepared, opts)
      }
      await expect(drain(agent, 'UNPERSISTED_FIRST_PROMPT')).rejects.toThrow(CoordinatorUnknownError)
      store.commit = originalCommit

      const report = await importLegacySession({
        store,
        legacyTodosReader: async () => null,
        legacyReader: async () => ({
          metadata: {
            id: sessionId,
            cwd: '/legacy',
            model: 'legacy-model',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            messageCount: 2,
          },
          messages: [
            { id: 'legacy-u1', role: 'user' as const, content: 'IMPORTED_READFAULT_INSTRUCTION' },
            { id: 'legacy-a1', role: 'assistant' as const, content: 'IMPORTED_READFAULT_REPLY' },
          ],
        }),
      }, sessionId)
      expect(report.status).toBe('imported')

      let failRead = true
      if (failurePoint === 'loadSession') {
        const original = store.loadSession.bind(store)
        store.loadSession = async (sid) => {
          if (failRead) {
            failRead = false
            throw new Error('transient loadSession failure')
          }
          return original(sid)
        }
      } else if (failurePoint === 'loadContext') {
        const original = store.loadContext.bind(store)
        store.loadContext = async (sid, branchId) => {
          if (failRead) {
            failRead = false
            throw new Error('transient loadContext failure')
          }
          return original(sid, branchId)
        }
      } else {
        const original = store.loadRecords.bind(store)
        store.loadRecords = async (sid, ids) => {
          if (failRead) {
            failRead = false
            throw new Error('transient loadRecords failure')
          }
          return original(sid, ids)
        }
      }

      await expect(drain(agent, 'Y_RETRY_AFTER_READ_FAILURE')).rejects.toThrow('transient')
      expect(failRead).toBe(false)
      expect(requests).toHaveLength(0)

      await drain(agent, 'Y_RETRY_AFTER_READ_FAILURE')
      await drain(agent, 'Z_AFTER_READ_FAILURE')

      expect(requests).toHaveLength(2)
      for (const request of requests) {
        const serialized = JSON.stringify(request)
        expect(serialized.match(/IMPORTED_READFAULT_INSTRUCTION/g)).toHaveLength(1)
        expect(serialized).toContain('IMPORTED_READFAULT_REPLY')
      }
    }
  })
})
