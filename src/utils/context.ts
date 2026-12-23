/**
 * System Context
 *
 * Builds the <environment> block for the system prompt:
 * - Model identity
 * - Working directory
 * - Git repo status
 * - Platform
 * - Runtime date (local YYYY-MM-DD + timezone + UTC offset)
 *
 * Project instructions (AGENTS.md) are handled separately by agents-md.ts.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

const DATE_GUIDANCE =
  'Use this runtime date as the sole source of truth when interpreting relative dates such as "today", "tomorrow", "this week", or "this month". Dates in conversation history, compacted summaries, and memory are historical context from their original time and must not override this runtime date. If the user explicitly specifies a business date or timezone for a request, follow the user\'s explicit instruction for that request.'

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
 * Resolve the static environment fields once, split around the runtime date lines.
 *
 * `beforeDate` ends with the newline immediately before `Today's date: ...`;
 * `afterDate` starts with the newline before `</environment>`.
 */
export async function getSystemContextParts(
  cwd: string,
  model?: string,
): Promise<{ beforeDate: string; afterDate: string }> {
  const lines: string[] = ['<environment>']
  if (model) {
    lines.push(`You are powered by the model named ${model}.`)
  }
  lines.push('Here is some useful information about the environment you are running in:')
  lines.push(`Working directory: ${cwd}`)
  lines.push(`Is directory a git repo: ${await isGitRepo(cwd) ? 'yes' : 'no'}`)
  lines.push(`Platform: ${process.platform}`)

  return {
    beforeDate: lines.join('\n') + '\n',
    afterDate: '\n</environment>',
  }
}

/**
 * Get system context for the system prompt.
 *
 * Outputs one <environment> XML block containing model identity, environment
 * fields, runtime date, and date-priority guidance. Existing callers may keep
 * passing only `(cwd, model)`; `now` and `timeZone` are optional test seams.
 */
export async function getSystemContext(
  cwd: string,
  model?: string,
  now: Date = new Date(),
  timeZone?: string | null,
): Promise<string> {
  const parts = await getSystemContextParts(cwd, model)
  return parts.beforeDate + getCurrentDateLines(now, timeZone) + parts.afterDate
}

function normalizeUtcOffset(value: string): string {
  if (value === 'GMT' || value === 'UTC') return 'UTC+00:00'
  return value.replace(/^(GMT|UTC)/, 'UTC')
}

function offsetNameAt(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  }).formatToParts(instant)
  return parts.find(p => p.type === 'timeZoneName')?.value ?? 'GMT'
}

function parseOffsetMinutes(value: string): number {
  if (value === 'GMT' || value === 'UTC') return 0
  const match = /^(?:GMT|UTC)([+-])(\d{2}):(\d{2})$/.exec(value)
  if (!match) return 0
  const sign = match[1] === '-' ? -1 : 1
  return sign * (Number(match[2]) * 60 + Number(match[3]))
}

function formatOffsetMinutes(totalMinutes: number): string {
  const sign = totalMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(totalMinutes)
  const hours = String(Math.floor(abs / 60)).padStart(2, '0')
  const minutes = String(abs % 60).padStart(2, '0')
  return `UTC${sign}${hours}:${minutes}`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatDateLines(date: string, zoneLabel: string, offset: string): string {
  return [
    `Today's date: ${date} (${zoneLabel}, ${offset})`,
    DATE_GUIDANCE,
  ].join('\n')
}

function getIanaDateLines(now: Date, timeZone: string): string {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const get = (type: string) => dateParts.find(p => p.type === type)?.value ?? ''
  const year = Number(get('year'))
  const month = Number(get('month'))
  const day = Number(get('day'))
  const date = `${get('year')}-${get('month')}-${get('day')}`

  // Resolve the offset at local noon of this local date, not at `now`.
  // The line is therefore a pure function of (local date, timezone), so
  // same-day turns stay byte-identical even on DST transition days.
  const noonAsUtc = Date.UTC(year, month - 1, day, 12, 0, 0)
  let noonInstant = noonAsUtc
  for (let i = 0; i < 2; i++) {
    noonInstant = noonAsUtc - parseOffsetMinutes(offsetNameAt(new Date(noonInstant), timeZone)) * 60_000
  }
  const offset = normalizeUtcOffset(offsetNameAt(new Date(noonInstant), timeZone))
  return formatDateLines(date, timeZone, offset)
}

function getLocalFallbackDateLines(now: Date): string {
  const year = now.getFullYear()
  const month = now.getMonth() + 1
  const day = now.getDate()
  const date = `${year}-${pad2(month)}-${pad2(day)}`

  // Missing IANA names can occur for fixed-offset TZ values such as TZ=CST-8.
  // Local Date fields still carry the correct local calendar date; use local
  // noon to keep the offset stable across a local DST transition day.
  const localNoon = new Date(year, month - 1, day, 12, 0, 0)
  const offset = formatOffsetMinutes(-localNoon.getTimezoneOffset())
  return formatDateLines(date, 'local time', offset)
}

/**
 * Build the runtime date lines embedded inside <environment>.
 *
 * Contains local YYYY-MM-DD, timezone label, UTC offset, and priority guidance.
 * A missing IANA timezone falls back to local Date calendar fields, never UTC.
 */
export function getCurrentDateLines(
  now: Date = new Date(),
  timeZone?: string | null,
): string {
  if (timeZone === null || timeZone === '') {
    return getLocalFallbackDateLines(now)
  }
  if (typeof timeZone === 'string') {
    return getIanaDateLines(now, timeZone)
  }

  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (resolved && resolved.trim().length > 0) {
    return getIanaDateLines(now, resolved)
  }
  return getLocalFallbackDateLines(now)
}
