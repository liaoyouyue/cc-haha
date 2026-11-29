import { readFileSync } from 'node:fs'
import { ensureDir, readJsonOr, sha256Text, writeJsonAtomic } from './fs.ts'
import { assertStateWritable, autoevoDir, ledgerPath, scopedLockPath } from './paths.ts'
import { isProcessRunning } from './lock.ts'
import type { AutoevoLedger, AutoevoTaskRecord, AutoevoTaskStatus } from './types.ts'

export function emptyLedger(): AutoevoLedger {
  return { version: 1, tasks: [], locks: {} }
}

export function loadLedger(root: string): AutoevoLedger {
  ensureDir(autoevoDir(root))
  const ledger = readJsonOr<AutoevoLedger>(ledgerPath(root), emptyLedger())
  if (ledger.version !== 1 || !Array.isArray(ledger.tasks) || typeof ledger.locks !== 'object') {
    throw new Error('invalid ledger')
  }
  return ledger
}

export function saveLedger(_logicalRoot: string, ledger: AutoevoLedger): void {
  // root 不参与路径解析；状态根由 AUTOVEVO_STATE_DIR 决定，写入前必须通过守卫。
  assertStateWritable()
  writeJsonAtomic(ledgerPath(_logicalRoot), ledger)
}

export function taskFingerprint(title: string, input: unknown): string {
  return sha256Text(JSON.stringify({ title, input }))
}

export function findByFingerprint(ledger: AutoevoLedger, fingerprint: string): AutoevoTaskRecord | undefined {
  return ledger.tasks.find(t => t.fingerprint === fingerprint)
}

export function upsertTask(ledger: AutoevoLedger, task: AutoevoTaskRecord): AutoevoLedger {
  const idx = ledger.tasks.findIndex(t => t.id === task.id)
  const tasks = ledger.tasks.slice()
  if (idx >= 0) tasks[idx] = task
  else tasks.push(task)
  return { ...ledger, tasks }
}

export function makeTask(params: {
  id: string
  title: string
  fingerprint: string
  maxAttempts: number
  workerId?: string
}): AutoevoTaskRecord {
  const now = new Date().toISOString()
  return {
    id: params.id,
    fingerprint: params.fingerprint,
    title: params.title,
    status: 'pending',
    attempts: 0,
    maxAttempts: params.maxAttempts,
    createdAt: now,
    updatedAt: now,
    workerId: params.workerId,
  }
}

export function markTask(task: AutoevoTaskRecord, status: AutoevoTaskStatus, patch: Partial<AutoevoTaskRecord> = {}): AutoevoTaskRecord {
  const now = new Date().toISOString()
  return {
    ...task,
    ...patch,
    status,
    updatedAt: now,
    completedAt: status === 'completed' ? now : task.completedAt,
  }
}

export function recoverInterrupted(root: string): AutoevoLedger {
  const ledger = loadLedger(root)
  let changed = false
  const tasks = ledger.tasks.map(t => {
    if (t.status === 'running') {
      // 新进程启动不能把其他仍持有活锁的任务当成崩溃任务。
      let ownerPid = 0
      try {
        ownerPid = JSON.parse(readFileSync(scopedLockPath(root, 'task-' + t.fingerprint.slice(0, 16)), 'utf8')).pid
      } catch {}
      if (isProcessRunning(ownerPid)) return t
      changed = true
      return markTask(t, 'pending', { lastError: 'recovered after interrupted run', workerId: undefined })
    }
    return t
  })
  const next = { ...ledger, tasks, locks: {} }
  if (changed || Object.keys(ledger.locks).length > 0) saveLedger(root, next)
  return next
}
