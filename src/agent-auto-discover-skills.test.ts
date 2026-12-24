import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { readdir } from 'fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Agent, type QueryOverrides } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import { loadSkillsFromFilesystem, registerSkill, unregisterSkill } from './skills/index.js'
import { SkillTool } from './tools/skill.js'
import type { AgentOptions, SkillContext } from './types.js'
import type { CreateMessageParams, CreateMessageResponse, LLMProvider } from './providers/types.js'

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  const wrappedReaddir = (...args: Parameters<typeof actual.readdir>) => actual.readdir(...args)
  return { ...actual, readdir: vi.fn(wrappedReaddir) }
})

const tempDirs: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeSkill(skillsRoot: string, name: string, body: string): Promise<void> {
  const dir = join(skillsRoot, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} fixture\n---\n${body}\n`,
    'utf8',
  )
}

async function writeText(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, 'utf8')
}

interface Fixture {
  home: string
  project: string
  extraUser: string
}

async function makeFixture(): Promise<Fixture> {
  const root = await tempDir('agent-200-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  const extraUser = join(root, 'extra-user')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  await writeSkill(join(home, '.agents', 'skills'), 'user-skill', 'USER SKILL BODY')
  await writeSkill(extraUser, 'extra-skill', 'EXTRA SKILL BODY')
  await writeSkill(join(project, '.agents', 'skills'), 'project-skill', 'PROJECT SKILL BODY')
  await writeText(join(home, '.agents', 'AGENTS.md'), 'USER AGENTS MARKER')
  await writeText(join(project, 'AGENTS.md'), 'PROJECT AGENTS MARKER')
  return { home, project, extraUser }
}

function baseOptions(f: Fixture): AgentOptions {
  return {
    model: 'test-model',
    apiKey: 'test-key',
    cwd: f.project,
    settingSources: ['user', 'project'],
    extraUserSkillDirs: [f.extraUser],
    enableFileRevert: false,
    mcpServers: {},
  }
}

interface CapturedRequest {
  system: string
  messages: unknown
}

function captureProvider(requests: CapturedRequest[]): LLMProvider {
  return {
    apiType: 'openai-completions',
    async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
      requests.push({ system: params.system, messages: params.messages })
      return {
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
      }
    },
  }
}

function setProvider(agent: Agent, provider: LLMProvider): void {
  ;(agent as unknown as { provider: LLMProvider }).provider = provider
}

async function drain(agent: Agent, prompt = 'hello'): Promise<void> {
  for await (const _event of agent.query(prompt)) { /* drain */ }
}

async function seedSession(store: InMemorySessionStore): Promise<void> {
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
}

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AgentOptions.autoDiscoverSkills (issue #200)', () => {
  it.each([undefined, true])('scans configured roots when autoDiscoverSkills is %s', async (flag) => {
    const f = await makeFixture()
    const agent = new Agent({
      ...baseOptions(f),
      ...(flag === undefined ? {} : { autoDiscoverSkills: flag }),
    })
    try {
      await agent.getMessageHistory()
      expect(agent.skillRegistry.has('user-skill')).toBe(true)
      expect(agent.skillRegistry.has('extra-skill')).toBe(true)
      expect(agent.skillRegistry.has('project-skill')).toBe(true)
    } finally {
      await agent.close()
    }
  })

  it('never calls readdir on configured skill roots when disabled', async () => {
    const f = await makeFixture()
    const roots = [join(f.home, '.agents', 'skills'), f.extraUser, join(f.project, '.agents', 'skills')]
    const readdirMock = vi.mocked(readdir)
    readdirMock.mockClear()
    try {
      const enabled = new Agent(baseOptions(f))
      try {
        await enabled.getMessageHistory()
      } finally {
        await enabled.close()
      }
      const rootReads = () => readdirMock.mock.calls.filter(([p]) => roots.includes(String(p))).map(([p]) => String(p))
      expect(rootReads().length).toBeGreaterThan(0)

      readdirMock.mockClear()
      const disabled = new Agent({ ...baseOptions(f), autoDiscoverSkills: false })
      try {
        await disabled.getMessageHistory()
        await disabled.reloadSkills()
      } finally {
        await disabled.close()
      }
      expect(rootReads()).toEqual([])
    } finally {
      readdirMock.mockClear()
    }
  })

  it('skips all automatic skill roots on fresh setup but still loads AGENTS.md', async () => {
    const f = await makeFixture()
    const requests: CapturedRequest[] = []
    const agent = new Agent({ ...baseOptions(f), autoDiscoverSkills: false })
    setProvider(agent, captureProvider(requests))
    try {
      await agent.getMessageHistory()
      expect(agent.skillRegistry.has('user-skill')).toBe(false)
      expect(agent.skillRegistry.has('extra-skill')).toBe(false)
      expect(agent.skillRegistry.has('project-skill')).toBe(false)

      await drain(agent)
      expect(requests).toHaveLength(1)
      expect(requests[0]!.system).toContain('USER AGENTS MARKER')
      expect(requests[0]!.system).toContain('PROJECT AGENTS MARKER')
      expect(requests[0]!.system).not.toContain('project-skill')
      expect(requests[0]!.system).not.toContain('user-skill')
      expect(requests[0]!.system).not.toContain('extra-skill')
    } finally {
      await agent.close()
    }
  })

  it('skips automatic skill roots on resume', async () => {
    const f = await makeFixture()
    const store = new InMemorySessionStore()
    await seedSession(store)
    const agent = new Agent({
      ...baseOptions(f),
      autoDiscoverSkills: false,
      store,
      resume: 'old',
    })
    try {
      expect(await agent.getMessageHistory()).toEqual([
        expect.objectContaining({ role: 'user', content: 'hello' }),
      ])
      expect(agent.skillRegistry.has('user-skill')).toBe(false)
      expect(agent.skillRegistry.has('extra-skill')).toBe(false)
      expect(agent.skillRegistry.has('project-skill')).toBe(false)
    } finally {
      await agent.close()
    }
  })

  it('does not scan during subsequent queries when disabled', async () => {
    const f = await makeFixture()
    const requests: CapturedRequest[] = []
    const agent = new Agent({ ...baseOptions(f), autoDiscoverSkills: false })
    setProvider(agent, captureProvider(requests))
    try {
      await agent.getMessageHistory()
      await writeSkill(join(f.project, '.agents', 'skills'), 'late-skill', 'LATE BODY')
      await drain(agent, 'one')
      await drain(agent, 'two')
      expect(agent.skillRegistry.has('late-skill')).toBe(false)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.system).not.toContain('late-skill')
    } finally {
      await agent.close()
    }
  })

  it('makes reloadSkills a no-op preserving manual filesystem loads when disabled', async () => {
    const f = await makeFixture()
    const onSkillsUpdated = vi.fn()
    const agent = new Agent({
      ...baseOptions(f),
      autoDiscoverSkills: false,
      onSkillsUpdated,
    })
    try {
      await agent.getMessageHistory()
      expect(agent.skillRegistry.has('project-skill')).toBe(false)

      const loaded = await loadSkillsFromFilesystem(f.project, ['project'], {}, agent.skillRegistry)
      expect(loaded.loaded).toBe(1)
      expect(agent.skillRegistry.has('project-skill')).toBe(true)

      await writeSkill(join(f.project, '.agents', 'skills'), 'late-skill', 'LATE BODY')
      const result = await agent.reloadSkills()

      expect(result.skills).toContain('project-skill')
      expect(result.added).toBeUndefined()
      expect(result.removed).toBeUndefined()
      expect(agent.skillRegistry.has('project-skill')).toBe(true)
      expect(agent.skillRegistry.has('late-skill')).toBe(false)
      expect(onSkillsUpdated).not.toHaveBeenCalled()

      const context = {
        toolUseId: 'tu_manual',
        resolvedSkills: [],
        skillRegistry: agent.skillRegistry,
      } as unknown as SkillContext
      const invoked = await SkillTool.call({ skill: 'project-skill' }, context)
      expect(invoked.is_error).not.toBe(true)
      expect(String(invoked.content)).toContain('PROJECT SKILL BODY')
    } finally {
      await agent.close()
    }
  })

  it('keeps programmatic skills visible and explicit root skills consistent with prompt and execution', async () => {
    const f = await makeFixture()
    const programmaticName = 'issue-200-programmatic'
    registerSkill({
      name: programmaticName,
      description: 'programmatic fixture',
      getPrompt: async () => [{ type: 'text', text: 'PROGRAMMATIC BODY' }],
    })
    const selectedSkill = {
      name: 'selected-skill',
      description: 'selected fixture',
      aliases: ['sel'],
      getPrompt: async () => [{ type: 'text' as const, text: 'SELECTED BODY' }],
    }
    const requests: CapturedRequest[] = []
    const agent = new Agent({
      ...baseOptions(f),
      autoDiscoverSkills: false,
      agent: {
        description: 'Main',
        prompt: '',
        capabilities: { skills: [selectedSkill] },
      },
    })
    setProvider(agent, {
      apiType: 'openai-completions',
      async createMessage(params: CreateMessageParams): Promise<CreateMessageResponse> {
        requests.push({ system: params.system, messages: params.messages })
        if (requests.length === 1) {
          return {
            content: [{ type: 'tool_use', id: 'tu_skill', name: 'Skill', input: { skill: 'sel' } }],
            stopReason: 'tool_use',
            usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
          }
        }
        return {
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1, totalInputTokens: 1 },
        }
      },
    })
    try {
      await agent.getMessageHistory()
      expect(agent.skillRegistry.has(programmaticName)).toBe(true)

      await drain(agent, 'use selected skill')
      expect(requests).toHaveLength(2)
      expect(requests[0]!.system).toContain('<name>selected-skill</name>')
      expect(requests[0]!.system).not.toContain('project-skill')
      expect(JSON.stringify(requests[1]!.messages)).toContain('SELECTED BODY')
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('PROJECT SKILL BODY')
    } finally {
      unregisterSkill(programmaticName)
      await agent.close()
    }
  })

  it('keeps explicit empty skills empty while automatic discovery is disabled', async () => {
    const f = await makeFixture()
    const requests: CapturedRequest[] = []
    const agent = new Agent({
      ...baseOptions(f),
      autoDiscoverSkills: false,
      agent: {
        description: 'Main',
        prompt: '',
        capabilities: { skills: [] },
      },
    })
    setProvider(agent, captureProvider(requests))
    try {
      await agent.getMessageHistory()
      await drain(agent)
      expect(requests[0]!.system).not.toContain('<available_skills>')
      expect(requests[0]!.system).not.toContain('project-skill')
    } finally {
      await agent.close()
    }
  })

  it('rejects autoDiscoverSkills in QueryOverrides at the type level', () => {
    const invalidOverrides: QueryOverrides = {
      // @ts-expect-error autoDiscoverSkills is constructor-only
      autoDiscoverSkills: false,
    }
    expect(invalidOverrides).toEqual({ autoDiscoverSkills: false })
  })
})
