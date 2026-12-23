/**
 * Prompt builder — extracted from engine.ts
 *
 * Builds the system prompt and its environment sub-section
 * (system context, skills, subagents, AGENTS.md).
 */

import type { QueryEngineConfig } from '../types.js'
import { getCurrentDateBlock, getSystemContext } from '../utils/context.js'
import { loadAgentsMd } from '../utils/agents-md.js'
import { formatSkillsForSystemPrompt } from '../skills/registry.js'
import { SYSTEM_PROMPTS, resolvePrompt } from '../prompts/system-prompts.js'
import { truncateForCatalog } from '../tools/helpers.js'

/**
 * Build the environment portion of the system prompt.
 * Includes: system context, skills, subagent definitions, AGENTS.md.
 */
export async function buildEnvironmentPrompt(config: QueryEngineConfig): Promise<string> {
  const parts: string[] = []

  // Environment block (<env> XML with model identity, platform, date, etc.)
  try {
    const sysCtx = await getSystemContext(config.runtime.cwd, config.runtime.model)
    if (sysCtx) parts.push(sysCtx)
  } catch {
    // Context is best-effort
  }

  // Add skills — verbose XML format builds a complete cognitive map for the model
  const skillsXml = formatSkillsForSystemPrompt(
    config.resolved.skills,
    { cwd: config.runtime.cwd, settingSources: config.runtime.settingSources },
  )
  if (skillsXml) {
    parts.push(skillsXml)
  }

  // Add subagent definitions — XML format aligned with skills
  // Cross-validation: if neither Task nor MultiTask tool is available, subAgents
  // can't be invoked. Skip the block entirely to avoid advertising agents the
  // model has no way to spawn (mirrors the skills/Skill-tool check in
  // resolve-agent.ts).
  const hasSubagentTool = config.resolved.tools.some(t => t.name === 'Task' || t.name === 'MultiTask')
  if (hasSubagentTool && config.subAgents && Object.keys(config.subAgents).length > 0) {
    const agentEntries = Object.entries(config.subAgents).sort((a, b) => a[0].localeCompare(b[0]))
    const agentXml = agentEntries.map(([name, def]) => {
      // Mark the entry that matches the parent agent's agentId — that entry
      // IS the parent agent itself, registered so it can spawn fresh-context
      // copies of itself via Task/MultiTask.
      const selfAttr = name === config.agentId ? ' self="true"' : ''
      return [
        `<subagent${selfAttr}>`,
        `<name>${name}</name>`,
        `<description>${def.description}</description>`,
        '</subagent>',
      ].join('\n')
    })
    parts.push([
      '<available_subagents>',
      '<using_subagents>',
      SYSTEM_PROMPTS.subagent_guidance,
      '</using_subagents>',
      ...agentXml,
      '</available_subagents>',
    ].join('\n'))
  }

  // Deferred tools catalog — lets the model know what's FindTool-able
  if (config.resolved.deferredTools.length > 0) {
    const sorted = [...config.resolved.deferredTools].sort((a, b) => a.name.localeCompare(b.name))
    const toolXml = sorted.map(t => {
      const summary = t.shortDescription ?? truncateForCatalog(t.description)
      return [
        '<deferred_tool>',
        `<name>${t.name}</name>`,
        `<description>${summary}</description>`,
        '</deferred_tool>',
      ].join('\n')
    })
    parts.push([
      '<available_deferred_tools>',
      '<using_findtool>',
      SYSTEM_PROMPTS.findtool_guidance,
      '</using_findtool>',
      ...toolXml,
      '</available_deferred_tools>',
    ].join('\n'))
  }

  // Load AGENTS.md instructions (rendered as <instructions> XML block)
  const agentsMdContent = await loadAgentsMd(config.runtime.cwd, config.runtime.settingSources)
  if (agentsMdContent) {
    parts.push(agentsMdContent)
  }

  return parts.join('\n\n')
}

export interface SystemPromptParts {
  staticPrompt: string
}

/**
 * Build the static portion of the system prompt once per session:
 * base prompt + environment + optional appendPrompt.
 */
export async function buildSystemPromptParts(config: QueryEngineConfig): Promise<SystemPromptParts> {
  const basePrompt = resolvePrompt(config.resolved.definition.prompt) ?? SYSTEM_PROMPTS.default
  const envPrompt = await buildEnvironmentPrompt(config)

  let staticPrompt = basePrompt + '\n\n' + envPrompt
  if (config.resolved.definition.appendPrompt) {
    staticPrompt += '\n\n' + config.resolved.definition.appendPrompt
  }

  return { staticPrompt }
}

/**
 * Render a system prompt from pre-built parts, appending a fresh date block.
 */
export function renderSystemPrompt(parts: SystemPromptParts, now: Date = new Date()): string {
  return parts.staticPrompt + '\n\n' + getCurrentDateBlock(now)
}

/**
 * Build the full system prompt: base prompt + environment + optional appendPrompt + current date.
 */
export async function buildSystemPrompt(config: QueryEngineConfig, now: Date = new Date()): Promise<string> {
  return renderSystemPrompt(await buildSystemPromptParts(config), now)
}
