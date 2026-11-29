import { REPO_ROOT } from './paths.ts'
import { runTask } from './engine.ts'
import { issueRouterHealth } from './sources.ts'
import { recoverInterrupted } from './ledger.ts'
import { runUpstreamWatch } from './upstream-watch.ts'
import { runWithProductionWriteAuthorization } from './state-guard.ts'

/**
 * Single-task entry used by the desktop scheduler hook. Unlike dispatch(),
 * this never scans or rewrites the host task file: the server already decided
 * which task fired, and only the work item is executed here.
 */

export const AUTOEVO_TASK_NAMES = ['cchh-self-check', 'cchh-upstream-watch'] as const
export type AutoevoTaskName = (typeof AUTOEVO_TASK_NAMES)[number]

const SOURCE_BY_NAME: Record<string, 'health' | 'upstream'> = {
  'cchh-self-check': 'health',
  'cchh-upstream-watch': 'upstream',
}

export function isAutoevoTaskName(name?: string): name is AutoevoTaskName {
  return !!name && name in SOURCE_BY_NAME
}

/**
 * Local-time day bucket, matching the scheduler's own convention
 * (cronMatches and minuteKey both read local getHours/getDate). Bounded in
 * the fingerprint so the same task dedupes within one day — including across
 * restarts — but re-runs the next day even if nothing changed.
 */
export function dayBucket(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

// Recovery is a startup concern. Running it on every dispatch would reset a
// sibling task that is still running in the same process.
const recoveredRoots = new Set<string>()

export function recoverAutoevoOnce(root: string = REPO_ROOT): boolean {
  if (recoveredRoots.has(root)) return false
  recoveredRoots.add(root)
  recoverInterrupted(root)
  return true
}

export type AutoevoTaskResult = {
  name: string
  status: string
  attempts: number
}

export async function runAutoevoTaskByName(
  name: string,
  opts: { repoRoot?: string; upstreamRef?: string } = {},
): Promise<AutoevoTaskResult> {
  const source = SOURCE_BY_NAME[name]
  if (!source) throw new Error('not an autoevo task: ' + name)
  const root = opts.repoRoot || process.env.AUTOVEVO_REPO_ROOT || REPO_ROOT
  const upstreamRef = opts.upstreamRef || process.env.AUTOVEVO_UPSTREAM_REF || 'upstream/main'
  recoverAutoevoOnce(root)
  // 任务级显式授权：只有合法 autoevo 调度任务的执行窗口持生产写授权，
  // 作用域经 AsyncLocalStorage 传递，不触碰共享 process.env，并发会话不受影响。
  return runWithProductionWriteAuthorization(async () => {
    if (source === 'upstream') {
      const rec = await runUpstreamWatch(root, upstreamRef, { day: dayBucket() })
      return { name, status: rec.status, attempts: rec.attempts }
    }
    const topic = 'self-check'
    const rec = await runTask({
      root,
      title: name,
      topic,
      input: { source, upstreamRef, day: dayBucket() },
      maxAttempts: 2,
      checks: [
        (out: any) => ({
          ok: out?.ok === true && out?.data != null,
          reason: 'source did not return ok with data',
        }),
      ],
      run: async ({ priorExperiences }) => {
        const carried = priorExperiences.map(e => e.summary).filter(Boolean)
        const res = issueRouterHealth(root)
        res.data = { ...res.data, priorFindings: carried }
        return res
      },
    })
    return { name, status: rec.status, attempts: rec.attempts }
  })
}
