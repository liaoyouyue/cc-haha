import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, stateRoot } from './paths.ts'
import { runTask } from './engine.ts'
import { loadLedger, saveLedger, upsertTask, makeTask, markTask, recoverInterrupted, taskFingerprint, findByFingerprint } from './ledger.ts'
import { recordExperience, searchByTopic } from './experience.ts'
import { registerCandidate, deployCandidate } from './lib/gate.ts'
import { issueRouterHealth, upstreamDiff, readScheduledTasks, dueScheduledTasks, runGit, nextRunFor } from './sources.ts'
import { loopKey } from './recovery.ts'

/**
 * Autoevo dispatcher. Reuses the repo's real pieces instead of re-inventing:
 *  - cron grammar + due matching: src/shared/cron.ts (via sources.ts)
 *  - host scheduler file: ~/.claude/scheduled_tasks.json (read-only)
 *  - Issue Router CLI: scripts/issue-router/cli.ts (real process)
 *  - upstream diff: real git
 */

export type DispatchOptions = {
  repoRoot: string
  configDir?: string
  upstreamRef: string
  now?: Date
  maxRounds?: number
  autoApprove?: boolean
}

export type DispatchReport = {
  rounds: number
  fired: Array<{ taskId: string; name: string; cron: string; source: string; status: string; priorLessons: number }>
  skipped: Array<{ taskId: string; reason: string }>
  health: unknown
  upstream: unknown
  experiences: number
  approvals: number
}

const SOURCE_BY_NAME: Record<string, 'health' | 'upstream'> = {
  'cchh-self-check': 'health',
  'cchh-upstream-watch': 'upstream',
}

function topicFor(source: string): string {
  return source === 'health' ? 'self-check' : 'upstream-watch'
}

export async function dispatch(opts: DispatchOptions): Promise<DispatchReport> {
  const repoRoot = opts.repoRoot
  const now = opts.now ?? new Date()
  const report: DispatchReport = {
    rounds: 0,
    fired: [],
    skipped: [],
    health: null,
    upstream: null,
    experiences: 0,
    approvals: 0,
  }

  const tasks = readScheduledTasks(opts.configDir)
  const due = dueScheduledTasks(tasks, now)

  for (const t of due) {
    const source = SOURCE_BY_NAME[t.name]
    if (!source) {
      report.skipped.push({ taskId: t.id, reason: 'not an autoevo task' })
      continue
    }
    // Fingerprint excludes the tick time so the same scheduled task in a later
    // minute is recognised as the same work item.
    const input = { source, cron: t.cron, upstreamRef: opts.upstreamRef }
    const fingerprint = taskFingerprint(t.name, input)
    const ledger = loadLedger(repoRoot)
    const existing = findByFingerprint(ledger, fingerprint)
    if (existing && existing.status === 'completed') {
      report.skipped.push({ taskId: t.id, reason: 'duplicate content already completed' })
      continue
    }
    let priorLessonCount = 0
    const rec = await runTask({
      root: repoRoot,
      title: t.name,
      topic: topicFor(source),
      input,
      maxAttempts: 2,
      checks: [
        (out: any) => ({
          ok: out?.ok === true && out?.data != null,
          reason: 'source did not return ok with data',
        }),
      ],
      run: async ({ priorExperiences }) => {
        priorLessonCount = priorExperiences.length
        // Feed the previous round's findings into the source so the reuse is
        // real, not a counter.
        const carried = priorExperiences.map(e => e.summary).filter(Boolean)
        if (source === 'health') {
          const res = issueRouterHealth(repoRoot)
          res.data = { ...res.data, priorFindings: carried }
          report.health = res
          return res
        }
        const res = upstreamDiff(repoRoot, opts.upstreamRef)
        res.data = { ...res.data, priorFindings: carried }
        report.upstream = res
        return res
      },
    })
    report.fired.push({ taskId: t.id, name: t.name, cron: t.cron, source, status: rec.status, priorLessons: priorLessonCount })
    report.rounds += 1
  }

  report.experiences = searchByTopic(repoRoot, 'self-check', 50).length + searchByTopic(repoRoot, 'upstream-watch', 50).length
  return report
}
