import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { appendJsonl, ensureDir } from './fs.ts'
import { assertStateWritable, autoevoDir, progressPath, runsPath } from './paths.ts'
import { acquireLock } from './lock.ts'
import { loadLedger, makeTask, markTask, recoverInterrupted, saveLedger, taskFingerprint, upsertTask, findByFingerprint } from './ledger.ts'
import { recordExperience, searchByTopic, searchExperiences } from './experience.ts'
import { validateCompletion, type SemanticCheck } from './semantic.ts'
import { recordCall } from './recovery.ts'
import type { AutoevoTaskRecord } from './types.ts'

export type RunTaskOptions = {
  root: string
  title: string
  topic?: string
  input: unknown
  maxAttempts?: number
  workerId?: string
  checks?: Array<(output: unknown) => SemanticCheck>
  run: (ctx: { attempt: number; priorExperiences: ReturnType<typeof searchExperiences> }) => Promise<unknown>
}

// Startup recovery only: recovering on every dispatch would flip a sibling
// task that is still running in this same process back to pending.
const recoveredRoots = new Set<string>()

function recoverOnce(root: string): void {
  if (recoveredRoots.has(root)) return
  recoveredRoots.add(root)
  recoverInterrupted(root)
}

export async function runTask(opts: RunTaskOptions): Promise<AutoevoTaskRecord> {
  const root = opts.root
  // 写入状态前必须通过守卫：root 只是逻辑标识，路径由 AUTOVEVO_STATE_DIR 决定。
  assertStateWritable()
  ensureDir(autoevoDir(root))
  recoverOnce(root)
  const fingerprint = taskFingerprint(opts.title, opts.input)
  const workerId = opts.workerId ?? 'worker-' + process.pid
  // Lock per content fingerprint: identical work cannot run twice at once,
  // while different tasks are not blocked by each other.
  const release = await acquireLock(root, workerId, 5000, 'task-' + fingerprint.slice(0, 16))
  try {
    let ledger = loadLedger(root)
    const existing = findByFingerprint(ledger, fingerprint)
    if (existing && existing.status === 'completed') {
      return existing
    }
    // A task that exhausted its attempts must be retryable later: reset the
    // counter whenever the recorded attempts already reached the cap,
    // regardless of the stored status (a crash can leave it pending).
    const exhausted = existing && existing.attempts >= existing.maxAttempts && existing.status !== 'completed'
    let task = exhausted
      ? markTask(existing, 'pending', { attempts: 0, lastError: undefined })
      : existing ?? makeTask({
      id: randomUUID(),
      title: opts.title,
      fingerprint,
      maxAttempts: opts.maxAttempts ?? 2,
      workerId,
    })
    task = markTask(task, 'running', { attempts: task.attempts + 1, workerId, lastError: undefined })
    ledger = upsertTask(ledger, task)
    saveLedger(root, ledger)

    const topic = opts.topic ?? opts.title
    const prior = searchByTopic(root, topic, 3)
    let lastError = 'unknown'
    for (let attempt = task.attempts; attempt <= task.maxAttempts; attempt++) {
      try {
        const output = await opts.run({ attempt, priorExperiences: prior })
        // Completion requires an explicit semantic check: without one the
        // run's own exit code is not evidence that the work succeeded.
        if (!opts.checks || opts.checks.length === 0) {
          throw new Error('no semantic checks provided: refusing to mark completed')
        }
        const semantic = validateCompletion(output, opts.checks)
        if (!semantic.ok) throw new Error('semantic validation failed: ' + semantic.reason)
        task = markTask(task, 'completed', { output, attempts: attempt, lastError: undefined, workerId })
        ledger = upsertTask(loadLedger(root), task)
        saveLedger(root, ledger)
        recordExperience(root, {
          id: randomUUID(),
          fingerprint,
          topic,
          taskTitle: opts.title,
          // Store what actually happened so the next round can reuse it.
          summary: describeOutcome(output),
          outcome: 'success',
          createdAt: new Date().toISOString(),
          evidence: [task.id],
        })
        writeFileSync(progressPath(root), JSON.stringify({ lastTaskId: task.id, status: task.status, at: task.updatedAt }, null, 2))
        return task
      } catch (e: any) {
        lastError = e?.message ?? String(e)
        const guard = recordCall('runTask', { title: opts.title, attempt })
        if (guard.tripped) {
          lastError += ' | loop-guard tripped: ' + guard.entry.strategy
        }
        task = markTask(task, attempt < task.maxAttempts ? 'pending' : 'failed', { attempts: attempt, lastError, workerId })
        ledger = upsertTask(loadLedger(root), task)
        saveLedger(root, ledger)
        recordExperience(root, {
          id: randomUUID(),
          fingerprint,
          topic,
          taskTitle: opts.title,
          summary: 'failure: ' + lastError,
          outcome: 'failure',
          createdAt: new Date().toISOString(),
          evidence: [task.id, 'attempt:' + attempt],
        })
        if (attempt >= task.maxAttempts) break
      }
    }
    return task
  } finally {
    release()
  }
}

export function logRun(root: string, run: unknown): void {
  assertStateWritable()
  appendJsonl(runsPath(root), run)
}

/** Compact, reusable description of what a run produced. */
function describeOutcome(output: unknown): string {
  if (!output || typeof output !== 'object') return 'completed'
  const o = output as Record<string, any>
  const parts: string[] = []
  if (typeof o.detail === 'string') parts.push(o.detail)
  const data = o.data
  if (data && typeof data === 'object') {
    const d = data as Record<string, any>
    for (const key of ['routerState', 'behind', 'ahead', 'changedFiles', 'issues', 'runs']) {
      if (d[key] !== undefined) parts.push(key + '=' + JSON.stringify(d[key]))
    }
  }
  return parts.length ? parts.join(' ') : 'completed'
}
