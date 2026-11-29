import { existsSync, readFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Text, writeJsonAtomic, readJsonOr, ensureDir } from '../fs.ts'
import { assertStateWritable, autoevoDir, ledgerPath, stateRoot } from '../paths.ts'
import type { AutoevoLedger, AutoevoTaskRecord, AutoevoTaskStatus } from '../types.ts'

/** Resolved at call time so tests can point the state at a temp dir. */
export function stateDir(): string {
  return stateRoot()
}

export function atomicWrite(p: string, data: string): void {
  // 所有经 lib/state 的状态写入（ledger/candidates/lessons）统一在此拦截。
  assertStateWritable()
  mkdirSync(dirname(p), { recursive: true })
  const tmp = p + '.tmp-' + process.pid
  writeFileSync(tmp, data, 'utf8')
  try {
    renameSync(tmp, p)
  } catch (e: any) {
    // Windows rename cannot overwrite an existing target; remove then retry.
    if (e?.code !== 'EEXIST' && e?.code !== 'EPERM' && e?.code !== 'EACCES') throw e
    try { rmSync(p, { force: true }) } catch {}
    renameSync(tmp, p)
  }
}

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
      changed = true
      return markTask(t, 'pending', { lastError: 'recovered after interrupted run', workerId: undefined })
    }
    return t
  })
  const next = { ...ledger, tasks, locks: {} }
  if (changed || Object.keys(ledger.locks).length > 0) saveLedger(root, next)
  return next
}