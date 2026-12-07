import { beforeEach, describe, expect, it, vi } from 'vitest'

const snapshotMock = vi.hoisted(() => ({
  constructed: [] as Array<{ worktree: string }>,
  init: vi.fn(async () => {}),
}))

vi.mock('./snapshot/index.js', () => ({
  SnapshotEngine: class {
    constructor(options: { worktree: string }) {
      snapshotMock.constructed.push(options)
    }
    init = snapshotMock.init
  },
}))

vi.mock('./snapshot/git-detector.js', () => ({
  isGitAvailable: vi.fn(async () => true),
}))

import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'

beforeEach(() => {
  snapshotMock.constructed.length = 0
  snapshotMock.init.mockClear()
})

describe('v4 resume common initialization (issue #184)', () => {
  it('auto-initializes SnapshotEngine after a successful resume when file revert is enabled', async () => {
    const store = new InMemorySessionStore()
    const coordinator = new WriteCoordinator({ store })
    await coordinator.execute('old', {
      kind: 'checkpoint',
      expectedRevision: null,
      changeSet: {
        kind: 'checkpoint',
        branchId: 'b1',
        metadataPatch: {},
        newRecords: [{
          recordId: 'r1',
          actor: { kind: 'main' },
          message: { id: 'm1', role: 'user', content: 'hello' },
        }],
      },
    })

    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      store,
      resume: 'old',
      cwd: '/tmp/agent-184-snapshot-project',
      settingSources: [],
      enableFileRevert: true,
      mcpServers: {},
    })
    await agent.getMessageHistory()

    expect(snapshotMock.constructed).toHaveLength(1)
    expect(snapshotMock.constructed[0].worktree).toBe('/tmp/agent-184-snapshot-project')
    expect(snapshotMock.init).toHaveBeenCalledTimes(1)
  })
})
