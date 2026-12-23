import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getCurrentDateLines, getSystemContext } from './context.js'

const execFileAsync = promisify(execFile)

describe('getSystemContext', () => {
  let gitDir: string
  let nonGitDir: string

  beforeEach(async () => {
    gitDir = await mkdtemp(join(tmpdir(), 'ctx-git-'))
    nonGitDir = await mkdtemp(join(tmpdir(), 'ctx-nogit-'))
    await execFileAsync('git', ['init'], { cwd: gitDir })
  })

  afterEach(async () => {
    await Promise.all([
      rm(gitDir, { recursive: true, force: true }),
      rm(nonGitDir, { recursive: true, force: true }),
    ])
  })

  it('reports "yes" inside a git repo', async () => {
    const out = await getSystemContext(gitDir, 'test-model')
    expect(out).toContain('Is directory a git repo: yes')
  })

  it('reports "no" outside a git repo', async () => {
    const out = await getSystemContext(nonGitDir)
    expect(out).toContain('Is directory a git repo: no')
  })

  it('does not block the event loop while running git check', async () => {
    // While getSystemContext is in-flight, a setTimeout(0) should still fire
    // approximately on time. execSync would block it.
    let tickFired = false
    const tick = new Promise<void>((resolve) => {
      const start = Date.now()
      setTimeout(() => {
        tickFired = true
        // Should fire within a few ms; execSync would delay it by git startup time
        expect(Date.now() - start).toBeLessThan(500)
        resolve()
      }, 1)
    })

    await Promise.all([
      getSystemContext(gitDir),
      tick,
    ])
    expect(tickFired).toBe(true)
  })

  it('includes the runtime date and guidance inside the environment block', async () => {
    const out = await getSystemContext(
      nonGitDir,
      'test-model',
      new Date('2026-12-19T07:36:00Z'),
      'Asia/Shanghai',
    )

    const envStart = out.indexOf('<environment>')
    const envEnd = out.indexOf('</environment>')
    const dateIndex = out.indexOf("Today's date:")
    const guidanceIndex = out.indexOf('sole source of truth when interpreting relative dates')

    expect(envStart).toBeGreaterThanOrEqual(0)
    expect(dateIndex).toBeGreaterThan(envStart)
    expect(guidanceIndex).toBeGreaterThan(dateIndex)
    expect(guidanceIndex).toBeLessThan(envEnd)
    expect(out).toContain("Today's date: 2026-12-19 (Asia/Shanghai, UTC+08:00)")
    expect(out.match(/Today's date:/g)).toHaveLength(1)
    expect(out).not.toContain('<current_date>')
  })
})

describe('getCurrentDateLines (issue #194)', () => {
  it('formats local date, IANA timezone, UTC offset, and priority guidance', () => {
    const lines = getCurrentDateLines(new Date('2026-12-19T07:36:00Z'), 'Asia/Shanghai')
    expect(lines).toContain("Today's date: 2026-12-19 (Asia/Shanghai, UTC+08:00)")
    expect(lines).not.toContain('<current_date>')
    expect(lines).toContain('sole source of truth')
    expect(lines).toContain('conversation history, compacted summaries, and memory')
    expect(lines).toContain("user's explicit instruction")
  })

  it('uses the local date when UTC date differs', () => {
    const lines = getCurrentDateLines(new Date('2026-12-19T23:30:00Z'), 'Asia/Shanghai')
    expect(lines).toContain("Today's date: 2026-12-20 (Asia/Shanghai, UTC+08:00)")
    expect(lines).not.toContain("Today's date: 2026-12-19")
  })

  it('normalizes UTC offset to UTC+00:00', () => {
    const lines = getCurrentDateLines(new Date('2026-12-19T23:30:00Z'), 'UTC')
    expect(lines).toContain("Today's date: 2026-12-19 (UTC, UTC+00:00)")
  })

  it('keeps the same offset across a DST transition local date via local-noon resolution', () => {
    const morning = getCurrentDateLines(new Date('2026-03-08T06:00:00Z'), 'America/New_York')
    const noon = getCurrentDateLines(new Date('2026-03-08T16:00:00Z'), 'America/New_York')
    expect(morning).toBe(noon)
    expect(morning).toContain("Today's date: 2026-03-08 (America/New_York, UTC-04:00)")
  })

  it('formats negative and half-hour offsets', () => {
    expect(getCurrentDateLines(new Date('2026-12-19T12:00:00Z'), 'America/New_York'))
      .toContain('UTC-05:00')
    expect(getCurrentDateLines(new Date('2026-12-19T12:00:00Z'), 'Asia/Kolkata'))
      .toContain('UTC+05:30')
  })

  it('uses local Date fields and offset when the IANA timezone name is missing', async () => {
    const script = [
      "import { getCurrentDateLines } from './src/utils/context.ts'",
      "process.stdout.write(getCurrentDateLines(new Date('2026-12-12T16:30:00Z')))",
    ].join('; ')
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        env: { ...process.env, TZ: 'CST-8' },
      },
    )

    expect(stdout).toContain("Today's date: 2026-12-13 (local time, UTC+08:00)")
    expect(stdout).not.toContain("Today's date: 2026-12-12 (UTC")
  })
})
