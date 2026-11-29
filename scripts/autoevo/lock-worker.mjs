// One lock contender. Exit 0 = lock acquired, exit 1 = denied.
// Both workers wait for the same wall-clock barrier, so the race is real.
// Prints the interval it held the lock so mutual exclusion can be checked.
import { REPO_ROOT } from './paths.ts'
import { acquireLock } from './lock.ts'

const id = process.argv[2] ?? 'worker'
const holdMs = Number(process.argv[3] ?? '1200')
const timeoutMs = Number(process.argv[4] ?? '1500')
const startAt = Number(process.argv[5] ?? '0')

if (startAt > 0) {
  const waitMs = startAt - Date.now()
  if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs))
}
console.log('START ' + id + ' at ' + Date.now())
try {
  const release = await acquireLock(REPO_ROOT, id, timeoutMs)
  const start = Date.now()
  await new Promise(r => setTimeout(r, holdMs))
  const end = Date.now()
  console.log('acquired ' + id + ' HELD ' + start + ' ' + end)
  release()
  process.exit(0)
} catch (e) {
  console.log('denied ' + id + ': ' + (e?.message ?? e))
  process.exit(1)
}
