import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseCronExpression } from '../../src/shared/cron.ts'

/**
 * Real task sources. Nothing here is canned demo data:
 *  - issueRouterHealth  -> runs the repo's real Issue Router CLI
 *  - upstreamDiff       -> runs real git against the configured upstream ref
 *  - scheduledTasks     -> reads the real host scheduler file
 */

export type SourceResult = {
  ok: boolean
  detail: string
  data: Record<string, unknown>
}

/**
 * A spawnable bun runner. Inside the compiled desktop sidecar process.execPath
 * is the sidecar launcher itself, which rejects bun CLI flags; PATH usually
 * only offers bun.cmd, which spawnSync cannot execute directly. Prefer a real
 * bun.exe on PATH, then the runtime exe beside the current bun binary, then
 * `cmd /c <bun.cmd from PATH>`, then execPath (true bun, dev/test case).
 */
export function bunRunner(): { cmd: string; args: string[] } {
  const exe = process.execPath.toLowerCase()
  const fromPath = (Bun as any).which?.('bun.exe')
  if (fromPath && (fromPath as string).toLowerCase() !== exe) return { cmd: fromPath as string, args: [] }
  if (exe.endsWith('bun.exe')) return { cmd: process.execPath, args: [] }
  const sibling = join(dirname(process.execPath), 'bun.exe')
  if (existsSync(sibling)) return { cmd: sibling, args: [] }
  const cmdShim = (Bun as any).which?.('bun')
  if (cmdShim) return { cmd: 'cmd', args: ['/c', cmdShim as string] }
  return { cmd: process.execPath, args: [] }
}

export function runGit(cwd: string, args: string[], timeoutMs = 60000) {
  // A clean env: inherited GIT_DIR/GIT_WORK_TREE would point git at another
  // checkout and make the diff silently empty.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, env })
  return { code: r.status ?? -1, out: (r.stdout ?? '').trimEnd(), err: (r.stderr ?? '').trim() }
}

/**
 * Real Issue Router CLI: one JSON request/result, no mocks.
 * `routerCwd` points at the repository whose router database is inspected;
 * it defaults to the autoevo repo itself.
 */
export function issueRouterHealth(
  repoRoot: string,
  timeoutMs = 120000,
  routerCwd?: string,
): SourceResult {
  // AUTOVEVO_ROUTER_CWD points at the repository whose router database is
  // inspected (an isolated one by default); otherwise the autoevo repo.
  const cli = join(repoRoot, 'scripts', 'issue-router', 'cli.ts')
  if (!existsSync(cli)) {
    return { ok: false, detail: 'issue-router cli missing', data: {} }
  }
  const target = routerCwd ?? process.env.AUTOVEVO_ROUTER_CWD ?? repoRoot
  const runner = bunRunner()
  const r = spawnSync(runner.cmd, [...runner.args, '--no-env-file', cli, 'status', '--cwd', target], {
    cwd: target,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  const raw = (r.stdout ?? '').trim()
  let parsed: any = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, detail: 'unparsable issue-router output: ' + raw.slice(0, 160), data: {} }
  }
  // The source ran successfully when the CLI answered with valid JSON. The
  // router's own state (missing / populated) is the finding, not a tool error.
  const routerOk = parsed?.ok === true
  const errorCode = parsed?.error?.code ?? null
  const issues = Array.isArray(parsed?.result?.issues) ? parsed.result.issues.length : 0
  const runs = Array.isArray(parsed?.result?.runs) ? parsed.result.runs.length : 0
  const routerState = routerOk ? 'ready' : errorCode === 'database_missing' ? 'uninitialized' : 'error'
  return {
    // The tool ran, but the health verdict is the router's own state: an
    // uninitialized or errored router is not a healthy system.
    ok: routerOk,
    detail: routerOk
      ? `issue-router state ready: issues=${issues} runs=${runs}`
      : `issue-router state ${routerState}: ${errorCode ?? 'unknown'} ${parsed?.error?.message ?? ''}`.slice(0, 200),
    data: { routerState, routerOk, errorCode, issues, runs, raw: raw.slice(0, 400) },
  }
}

/** Real git diff between local HEAD and the configured upstream ref. */
export function upstreamDiff(repoRoot: string, upstreamRef: string): SourceResult {
  const head = runGit(repoRoot, ['rev-parse', 'HEAD'])
  if (head.code !== 0) {
    return { ok: false, detail: 'git rev-parse HEAD failed', data: {} }
  }
  const ref = runGit(repoRoot, ['rev-parse', '--verify', upstreamRef])
  if (ref.code !== 0) {
    return { ok: false, detail: 'upstream ref not available locally: ' + upstreamRef, data: { upstreamRef } }
  }
  const upstreamSha = ref.out
  const nameStatus = runGit(repoRoot, ['diff', '--name-status', '--merge-base', 'HEAD', upstreamSha])
  if (nameStatus.code !== 0) {
    return {
      ok: false,
      detail: 'git diff failed: ' + (nameStatus.err || 'code ' + nameStatus.code).slice(0, 200),
      data: { upstreamSha, nameStatusErr: nameStatus.err.slice(0, 200) },
    }
  }
  const log = runGit(repoRoot, ['log', '--oneline', '-20', 'HEAD..' + upstreamSha])
  const behind = runGit(repoRoot, ['rev-list', '--count', 'HEAD..' + upstreamSha])
  const ahead = runGit(repoRoot, ['rev-list', '--count', upstreamSha + '..HEAD'])
  const changed = nameStatus.code === 0
    ? nameStatus.out.split(/\r?\n/).filter(Boolean).map(line => {
        const parts = line.split(/\t+/)
        return { status: parts[0], file: parts[parts.length - 1] }
      })
    : []
  return {
    ok: nameStatus.code === 0 && log.code === 0,
    detail: `upstream ${upstreamSha.slice(0, 10)}: behind=${behind.out} ahead=${ahead.out} changedFiles=${changed.length}`,
    data: {
      upstreamSha,
      behind: Number(behind.out || 0),
      ahead: Number(ahead.out || 0),
      changedFiles: changed,
      recentCommits: log.code === 0 ? log.out.split(/\r?\n/).filter(Boolean).slice(0, 10) : [],
    },
  }
}

/**
 * Real host scheduler file. Read-only: the autoevo engine never writes the
 * user's scheduled_tasks.json.
 */
export function readScheduledTasks(configDir?: string): Array<Record<string, unknown>> {
  const dir = configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(os.homedir(), '.claude')
  const p = join(dir, 'scheduled_tasks.json')
  if (!existsSync(p)) return []
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { tasks?: unknown[] }
    return Array.isArray(parsed.tasks) ? (parsed.tasks as Array<Record<string, unknown>>) : []
  } catch {
    return []
  }
}

/**
 * Real cron matching using the repo's own grammar module, so autoevo fires on
 * exactly the same schedule semantics the host scheduler uses.
 */
export function dueScheduledTasks(
  tasks: Array<Record<string, unknown>>,
  now: Date,
): Array<{ id: string; name: string; cron: string }> {
  const due: Array<{ id: string; name: string; cron: string }> = []
  for (const t of tasks) {
    if (t.enabled === false) continue
    const cron = typeof t.cron === 'string' ? t.cron : ''
    if (!cron) continue
    const fields = parseCronExpression(cron)
    if (!fields) continue
    const min = now.getMinutes()
    const hour = now.getHours()
    const dom = now.getDate()
    const month = now.getMonth() + 1
    const dow = now.getDay()
    if (!fields.minute.includes(min)) continue
    if (!fields.hour.includes(hour)) continue
    if (!fields.month.includes(month)) continue
    const domWild = fields.dayOfMonth.length === 31
    const dowWild = fields.dayOfWeek.length === 7
    const domOk = fields.dayOfMonth.includes(dom)
    const dowOk = fields.dayOfWeek.includes(dow)
    if (domWild && dowWild) {
      // both wildcarded: always matches
    } else if (domWild) {
      if (!dowOk) continue
    } else if (dowWild) {
      if (!domOk) continue
    } else if (!domOk && !dowOk) {
      continue
    }
    due.push({ id: String(t.id ?? ''), name: String(t.name ?? ''), cron })
  }
  return due
}

/** Next occurrence for a cron string, using the repo's own scheduler helper. */
export function nextRunFor(cron: string, from: Date): string | null {
  const fields = parseCronExpression(cron)
  if (!fields) return null
  // local-time walk, bounded to one year
  const cursor = new Date(from.getTime())
  for (let i = 0; i < 366 * 24 * 60; i++) {
    cursor.setMinutes(cursor.getMinutes() + 1)
    if (dueScheduledTasks([{ id: 'x', name: 'x', cron, enabled: true }], cursor).length > 0) {
      return cursor.toISOString()
    }
  }
  return null
}
