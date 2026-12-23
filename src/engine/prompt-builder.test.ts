import { describe, it, expect } from 'vitest'
import {
  buildSystemPrompt,
  buildEnvironmentPrompt,
  buildSystemPromptParts,
  renderSystemPrompt,
} from './prompt-builder.js'
import type { QueryEngineConfig } from '../types.js'

function makeConfig(overrides: Partial<QueryEngineConfig> = {}): QueryEngineConfig {
  return {
    runtime: {
      provider: {} as any,
      model: 'test-model',
      maxTokens: 100,
      cwd: '/test',
      subprocessEnv: {},
      settingSources: [],
      toolServices: {
        askUser: null,
        findTool: { deferredTools: [], activatedTools: new Set() },
        config: new Map(),
        cron: null,
      },
    },
    resolved: {
      definition: { prompt: 'You are a test agent', allowedTools: [], availableSkills: [] },
      tools: [],
      deferredTools: [],
      skills: [],
    },
    subAgents: {},
    agentId: 'main',
    ...overrides,
  } as any
}

describe('buildSystemPrompt', () => {
  it('includes agent base prompt', async () => {
    const config = makeConfig()
    const prompt = await buildSystemPrompt(config)
    expect(prompt).toContain('You are a test agent')
  })

  it('includes appendPrompt when provided', async () => {
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', appendPrompt: 'Extra instructions', allowedTools: [], availableSkills: [] },
        tools: [],
        deferredTools: [],
        skills: [],
      },
    } as any)
    const prompt = await buildSystemPrompt(config)
    expect(prompt).toContain('Extra instructions')
  })
})

describe('runtime current date inside environment (issue #194)', () => {
  it('renders exactly one Today\'s date line inside <environment> and no current_date wrapper', async () => {
    const prompt = await buildSystemPrompt(makeConfig(), new Date('2026-12-19T12:00:00Z'))
    const envStart = prompt.indexOf('<environment>')
    const envEnd = prompt.indexOf('</environment>')
    const dateIndex = prompt.indexOf("Today's date:")

    expect(prompt.match(/Today's date:/g)).toHaveLength(1)
    expect(dateIndex).toBeGreaterThan(envStart)
    expect(dateIndex).toBeLessThan(envEnd)
    expect(prompt).not.toContain('<current_date>')
    expect(prompt).toMatch(/Today's date: \d{4}-\d{2}-\d{2} \(.+?, UTC[+-]\d{2}:\d{2}\)/)
  })

  it('keeps static before/after segments stable and changes only the date lines', async () => {
    const parts = await buildSystemPromptParts(makeConfig())
    const a = renderSystemPrompt(parts, new Date('2026-12-12T12:00:00Z'))
    const b = renderSystemPrompt(parts, new Date('2026-12-19T12:00:00Z'))
    const aDateText = a.slice(parts.beforeDate.length, a.length - parts.afterDate.length)
    const bDateText = b.slice(parts.beforeDate.length, b.length - parts.afterDate.length)

    expect(a).not.toBe(b)
    expect(a.startsWith(parts.beforeDate)).toBe(true)
    expect(a.endsWith(parts.afterDate)).toBe(true)
    expect(b.startsWith(parts.beforeDate)).toBe(true)
    expect(b.endsWith(parts.afterDate)).toBe(true)
    expect(aDateText).not.toBe(bDateText)
    expect(aDateText).not.toContain('<current_date>')
  })
})

describe('buildEnvironmentPrompt', () => {
  it('returns a non-empty string', async () => {
    const config = makeConfig()
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(typeof envPrompt).toBe('string')
  })

  it('omits Skills section when resolved.skills is empty (matches post-resolveAgent state)', async () => {
    // Simulate what resolveAgent produces when Skill tool is filtered out:
    // tools has no Skill, skills is []. prompt-builder should not inject the
    // Skills section.
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'Read', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [],  // resolveAgent already zeroed this
      },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).not.toContain('## Skills')
    expect(envPrompt).not.toContain('<available_skills>')
  })

  it('includes <sources> block when settingSources is non-empty', async () => {
    const config = makeConfig({
      runtime: {
        provider: {} as any,
        model: 'test-model',
        maxTokens: 100,
        cwd: '/test/project',
        subprocessEnv: {},
        settingSources: ['user', 'project'],
        toolServices: {
          askUser: null,
          findTool: { deferredTools: [], activatedTools: new Set() },
          config: new Map(),
          cron: null,
        },
      },
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'Skill', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [
          { name: 'demo', description: 'desc', getPrompt: async () => [] } as any,
        ],
      },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).toContain('<sources>')
    expect(envPrompt).toContain('user: ~/.agents/skills')
    expect(envPrompt).toContain('project: /test/project/.agents/skills')
  })

  it('injects <available_deferred_tools> catalog when deferredTools non-empty', async () => {
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'FindTool', call: () => Promise.resolve({}) } as any],
        deferredTools: [
          {
            name: 'CronList',
            description: 'long description that would be expensive to inject',
            shortDescription: 'List scheduled tasks',
            call: () => Promise.resolve({}),
          } as any,
        ],
        skills: [],
      },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).toContain('<available_deferred_tools>')
    expect(envPrompt).toContain('<using_findtool>')
    expect(envPrompt).toContain('</using_findtool>')
    expect(envPrompt).toContain('<deferred_tool>')
    expect(envPrompt).toContain('<name>CronList</name>')
    expect(envPrompt).toContain('<description>List scheduled tasks</description>')
    expect(envPrompt).toContain('</available_deferred_tools>')
    // The catalog uses shortDescription, not the long description
    expect(envPrompt).not.toContain('long description that would be expensive')
  })

  it('catalog falls back to description when shortDescription absent', async () => {
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'FindTool', call: () => Promise.resolve({}) } as any],
        deferredTools: [
          {
            name: 'Mystery',
            // 250 chars — longer than the 200 default, exercises truncation path
            description: 'A'.repeat(250),
            call: () => Promise.resolve({}),
            // shortDescription intentionally absent
          } as any,
        ],
        skills: [],
      },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    // Helper truncates to 200 + ...(more)
    expect(envPrompt).toContain('<name>Mystery</name>')
    expect(envPrompt).toContain('<description>' + 'A'.repeat(200) + '...(more)' + '</description>')
  })

  it('injects <available_subagents> when subAgents non-empty AND Task tool is available', async () => {
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'Task', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [],
      },
      subAgents: { researcher: { description: 'research helper', prompt: 'p' } as any },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).toContain('<available_subagents>')
    expect(envPrompt).toContain('<name>researcher</name>')
  })

  it('injects <available_subagents> when MultiTask tool is available (Task absent)', async () => {
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'MultiTask', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [],
      },
      subAgents: { researcher: { description: 'research helper', prompt: 'p' } as any },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).toContain('<available_subagents>')
  })

  it('omits <available_subagents> when neither Task nor MultiTask tool is available (phantom guidance fix)', async () => {
    // subAgents is non-empty but Task/MultiTask are filtered out — advertising
    // agents the model cannot spawn would be misleading.
    const config = makeConfig({
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'Read', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [],
      },
      subAgents: { researcher: { description: 'research helper', prompt: 'p' } as any },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    expect(envPrompt).not.toContain('<available_subagents>')
    expect(envPrompt).not.toContain('researcher')
  })

  it('marks the subagent matching agentId with self="true" (parent agent itself)', async () => {
    // The parent agent always registers itself in subAgents under its own agentId
    // so it can spawn fresh-context copies of itself. That entry gets a self="true"
    // marker to distinguish it from other specialized subagents.
    const config = makeConfig({
      agentId: 'claude-code',
      resolved: {
        definition: { prompt: 'Base', allowedTools: [], availableSkills: [] },
        tools: [{ name: 'Task', call: () => Promise.resolve({}) } as any],
        deferredTools: [],
        skills: [],
      },
      subAgents: {
        'claude-code': { description: 'I am the main agent', prompt: 'p' } as any,
        researcher: { description: 'research helper', prompt: 'p' } as any,
      },
    } as any)
    const envPrompt = await buildEnvironmentPrompt(config)
    // The self entry is marked
    expect(envPrompt).toContain('<subagent self="true">\n<name>claude-code</name>')
    // Other entries are not marked
    expect(envPrompt).toContain('<subagent>\n<name>researcher</name>')
    // Only one self marker
    const selfCount = (envPrompt.match(/self="true"/g) || []).length
    expect(selfCount).toBe(1)
  })
})
