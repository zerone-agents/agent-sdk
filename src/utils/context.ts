/**
 * System Context
 *
 * Builds the <environment> block for the system prompt:
 * - Model identity
 * - Working directory
 * - Git repo status
 * - Platform
 *
 * Project instructions (AGENTS.md) are handled separately by agents-md.ts.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/**
 * Check whether a directory is inside a git repository.
 */
async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--git-dir'], {
      cwd,
      timeout: 3000,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Get system context for the system prompt.
 *
 * Outputs an <environment> XML block containing the model identity line,
 * a brief preamble, and the environment fields — mirroring OpenCode's
 * environment injection format.
 *
 * Example output:
 *
 *   <environment>
 *   You are powered by the model named claude-sonnet-4-6.
 *   Here is some useful information about the environment you are running in:
 *   Working directory: /Users/zero/project
 *   Is directory a git repo: yes
 *   Platform: darwin
 *   </environment>
 */
export async function getSystemContext(cwd: string, model?: string): Promise<string> {
  const lines: string[] = []

  lines.push('<environment>')
  if (model) {
    lines.push(`You are powered by the model named ${model}.`)
  }
  lines.push('Here is some useful information about the environment you are running in:')
  lines.push(`Working directory: ${cwd}`)
  lines.push(`Is directory a git repo: ${await isGitRepo(cwd) ? 'yes' : 'no'}`)
  lines.push(`Platform: ${process.platform}`)
  lines.push('</environment>')

  return lines.join('\n')
}

function normalizeUtcOffset(value: string): string {
  if (value === 'GMT' || value === 'UTC') return 'UTC+00:00'
  return value.replace(/^(GMT|UTC)/, 'UTC')
}

/**
 * Build the runtime <current_date> block.
 *
 * Contains only the local date, IANA timezone, and UTC offset — no time of day.
 */
export function getCurrentDateBlock(
  now: Date = new Date(),
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZoneName: 'longOffset',
  }).formatToParts(now)
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  const date = `${get('year')}-${get('month')}-${get('day')}`
  const offset = normalizeUtcOffset(get('timeZoneName') || 'GMT')

  return [
    '<current_date>',
    `Today's date: ${date} (${timeZone}, ${offset})`,
    'Use this runtime date as the sole source of truth when interpreting relative dates such as "today", "tomorrow", "this week", or "this month". Dates in conversation history, compacted summaries, and memory are historical context from their original time and must not override this runtime date. If the user explicitly specifies a business date or timezone for a request, follow the user\'s explicit instruction for that request.',
    '</current_date>',
  ].join('\n')
}
