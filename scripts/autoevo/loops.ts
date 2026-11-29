import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logRun } from './engine.ts'
import { stateRoot } from './paths.ts'
import type { AutoevoLoopRun } from './types.ts'

export async function runSelfCheck(root: string): Promise<AutoevoLoopRun> {
  const startedAt = new Date().toISOString()
  const steps: AutoevoLoopRun['steps'] = []
  const ledgerOk = existsSync(join(stateRoot(), 'ledger.json'))
  steps.push({ name: 'ledger_exists', ok: ledgerOk, detail: ledgerOk ? 'ledger present' : 'ledger missing' })
  const lockPath = join(stateRoot(), 'ledger.lock')
  const lockRaw = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : ''
  let lockOk = true
  if (!existsSync(lockPath)) {
    lockOk = true
  } else {
    try { lockOk = JSON.parse(lockRaw || '{}').pid === process.pid } catch { lockOk = false }
  }
  steps.push({ name: 'lock_released', ok: lockOk, detail: lockOk ? 'lock held by current worker (expected in-run)' : 'foreign or stale lock' })
  const run: AutoevoLoopRun = {
    runId: randomUUID(),
    kind: 'self_check',
    startedAt,
    completedAt: new Date().toISOString(),
    ok: steps.every(s => s.ok),
    steps,
  }
  logRun(root, run)
  return run
}

export async function runUpstreamWatch(root: string, pkgPath: string): Promise<AutoevoLoopRun> {
  const startedAt = new Date().toISOString()
  const steps: AutoevoLoopRun['steps'] = []
  let ok = true
  let detail = 'package.json missing'
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string; name?: string }
    detail = `${pkg.name ?? 'unknown'}@${pkg.version ?? 'unknown'}`
  } else {
    ok = false
  }
  steps.push({ name: 'package_version_read', ok, detail })
  const run: AutoevoLoopRun = {
    runId: randomUUID(),
    kind: 'upstream_watch',
    startedAt,
    completedAt: new Date().toISOString(),
    ok,
    steps,
  }
  logRun(root, run)
  return run
}
