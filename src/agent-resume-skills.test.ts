import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from './agent.js'
import { InMemorySessionStore } from './store/in-memory.js'
import { WriteCoordinator } from './store/coordinator.js'
import { SkillTool } from './tools/skill.js'
import type { AgentOptions, SkillContext } from './types.js'

/**
 * issue #184: successful v4 resume must continue through common filesystem
 * skill initialization instead of returning with an empty registry.
 */

const tmpDirs: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpDirs.push(dir)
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

function baseOptions(
  store: InMemorySessionStore,
  cwd: string,
  extraUserSkillDirs: string[],
): AgentOptions {
  return {
    model: 'test-model',
    apiKey: 'unused-test-key',
    store,
    cwd,
    settingSources: ['user', 'project'],
    extraUserSkillDirs,
    enableFileRevert: false,
    mcpServers: {},
  }
}

async function invokeSkill(agent: Agent, name: string) {
  const context = {
    toolUseId: `tu_${name}`,
    resolvedSkills: [],
    skillRegistry: agent.skillRegistry,
  } as unknown as SkillContext
  return SkillTool.call({ skill: name }, context)
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('v4 resume filesystem skills (issue #184)', () => {
  it('loads project and extra user skills for fresh and resumed agents and invokes them', async () => {
    const root = await tempDir('agent-184-skills-')
    const project = join(root, 'project')
    const extraUserSkills = join(root, 'extra-user-skills')
    await writeSkill(join(project, '.agents', 'skills'), 'project-skill', 'PROJECT SKILL BODY')
    await writeSkill(extraUserSkills, 'extra-user-skill', 'EXTRA USER SKILL BODY')
    const store = new InMemorySessionStore()
    await seedSession(store)

    const fresh = new Agent(baseOptions(store, project, [extraUserSkills]))
    const resumed = new Agent({
      ...baseOptions(store, project, [extraUserSkills]),
      resume: 'old',
    })
    await Promise.all([fresh.getMessageHistory(), resumed.getMessageHistory()])

    for (const agent of [fresh, resumed]) {
      expect(agent.skillRegistry.has('project-skill')).toBe(true)
      expect(agent.skillRegistry.has('extra-user-skill')).toBe(true)
    }

    const projectResult = await invokeSkill(resumed, 'project-skill')
    expect(projectResult.is_error).not.toBe(true)
    expect(String(projectResult.content)).toContain('PROJECT SKILL BODY')

    const userResult = await invokeSkill(resumed, 'extra-user-skill')
    expect(userResult.is_error).not.toBe(true)
    expect(String(userResult.content)).toContain('EXTRA USER SKILL BODY')
    expect(await resumed.getMessageHistory()).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
    ])
  })

  it('discovers a skill installed between the initial setup and resume without reloadSkills', async () => {
    const root = await tempDir('agent-184-new-skill-')
    const project = join(root, 'project')
    const projectSkills = join(project, '.agents', 'skills')
    await mkdir(projectSkills, { recursive: true })
    const store = new InMemorySessionStore()
    await seedSession(store)
    const options = baseOptions(store, project, [])

    const initial = new Agent(options)
    await initial.getMessageHistory()
    expect(initial.skillRegistry.has('new-skill')).toBe(false)

    await writeSkill(projectSkills, 'new-skill', 'NEW SKILL BODY')
    const resumed = new Agent({ ...options, resume: 'old' })
    await resumed.getMessageHistory()

    expect(resumed.skillRegistry.has('new-skill')).toBe(true)
    const result = await invokeSkill(resumed, 'new-skill')
    expect(result.is_error).not.toBe(true)
    expect(String(result.content)).toContain('NEW SKILL BODY')
  })

  it('still rejects resume without a v4 store', async () => {
    const agent = new Agent({
      model: 'test-model',
      apiKey: 'unused-test-key',
      resume: 'old',
      enableFileRevert: false,
      mcpServers: {},
    })

    await expect(agent.getMessageHistory()).rejects.toThrow('resume requires AgentOptions.store')
  })
})
