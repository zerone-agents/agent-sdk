import { describe, expect, it } from 'vitest'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import { OwnershipMismatchError } from './store/errors.js'
import type { AgentOptions } from './types.js'
import type { SessionOwnership } from './store/types.js'

function base(store: InMemorySessionStore, coordinator: WriteCoordinator): AgentOptions {
  return {
    model: 'test-model',
    apiKey: 'test-key',
    store,
    coordinator,
    enableFileRevert: false,
    mcpServers: {},
  }
}

async function seedOwnedSession(store: InMemorySessionStore, coordinator: WriteCoordinator) {
  await coordinator.execute('root', { kind: 'register', ownership: { rootSessionId: 'root' } })
  const ownership: SessionOwnership = {
    rootSessionId: 'root',
    parentSessionId: 'root',
    parentToolUseId: 'tu-parent',
  }
  await coordinator.execute('owned-session', { kind: 'register', ownership })
  return ownership
}

describe('Agent resume ownership (issue #191)', () => {
  it('restores the complete persisted ownership chain', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    const ownership = await seedOwnedSession(store, coordinator)
    const agent = new Agent({ ...base(store, coordinator), resume: 'owned-session' })

    await agent.getMessageHistory()

    const internals = agent as unknown as { v4Ownership: SessionOwnership; rootSessionId: string }
    expect(internals.v4Ownership).toEqual(ownership)
    expect(internals.rootSessionId).toBe('root')
  })

  it('fails fast when explicit ownership conflicts with persisted ownership', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await seedOwnedSession(store, coordinator)
    const agent = new Agent({
      ...base(store, coordinator),
      resume: 'owned-session',
      ownership: { rootSessionId: 'different-root' },
    })

    await expect(agent.getMessageHistory()).rejects.toThrow(OwnershipMismatchError)
  })
})
