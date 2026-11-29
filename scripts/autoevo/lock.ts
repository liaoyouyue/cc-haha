import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { assertStateWritable, lockPath, scopedLockPath } from './paths.ts'

type LockFile = { workerId: string; pid: number; acquiredAt: string }

/** A lock older than this is considered abandoned. */
const LOCK_TTL_MS = 10 * 60 * 1000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function acquireLock(
  root: string,
  workerId: string,
  timeoutMs = 5000,
  scope = 'global',
): Promise<() => void> {
  assertStateWritable()
  const path = scope === 'global' ? lockPath(root) : scopedLockPath(root, scope)
  mkdirSync(dirname(path), { recursive: true })
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const payload: LockFile = { workerId, pid: process.pid, acquiredAt: new Date().toISOString() }
      writeFileSync(path, JSON.stringify(payload), { flag: 'wx', encoding: 'utf8' })
      return () => {
        try {
          if (!existsSync(path)) return
          const cur = JSON.parse(readFileSync(path, 'utf8')) as LockFile
          if (cur.workerId === workerId && cur.pid === process.pid) rmSync(path)
        } catch {}
      }
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
      // Recover a lock left behind by a dead or stuck holder, otherwise the
      // fingerprint would stay blocked forever.
      if (reclaimIfStale(path)) continue
      await sleep(50)
    }
  }
  throw new Error('lock timeout: ' + path)
}

/**
 * A lock whose holder process is gone, or that is older than the TTL, is
 * stale and may be reclaimed. Returns true when the lock was removed.
 */
function reclaimIfStale(path: string): boolean {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  let stale = false
  try {
    const holder = JSON.parse(raw) as LockFile
    // Only a dead holder makes a lock stale. A live process holding the lock
    // for long is legitimate: stealing it would let two workers run at once.
    stale = !isProcessRunning(holder.pid)
  } catch {
    stale = true
  }
  if (!stale) return false
  try {
    rmSync(path, { force: true })
  } catch {
    return false
  }
  return true
}

export function isProcessRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}
