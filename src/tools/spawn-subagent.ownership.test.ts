import { describe, expect, it } from 'vitest'
import { prepareChildOwnership } from './spawn-subagent.js'
import { InMemorySessionStore } from '../store/in-memory.js'
import { WriteCoordinator } from '../store/coordinator.js'

describe('prepareChildOwnership session identity (issue #191)', () => {
  it('registers the real sessionId and parents the child to it', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })

    const ownership = await prepareChildOwnership(
      { sessionId: 'session-a' },
      'tu-1',
      coordinator,
    )

    expect(ownership).toEqual({
      rootSessionId: 'session-a',
      parentSessionId: 'session-a',
      parentToolUseId: 'tu-1',
    })
    expect(await store.loadSession('session-a')).not.toBeNull()
  })

  it('preserves complete supplied ownership for an owned parent', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute('root', {
      kind: 'register',
      ownership: { rootSessionId: 'root' },
    })
    const parentOwnership = {
      rootSessionId: 'root',
      parentSessionId: 'root',
      parentToolUseId: 'tu-parent',
    }

    const ownership = await prepareChildOwnership(
      { sessionId: 'owned-parent', ownership: parentOwnership },
      'tu-child',
      coordinator,
    )

    expect(ownership).toEqual({
      rootSessionId: 'root',
      parentSessionId: 'owned-parent',
      parentToolUseId: 'tu-child',
    })
    expect((await store.loadSession('owned-parent'))!.ownership).toEqual(parentOwnership)
  })
})
