import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadLedger, makeTask, markTask, recoverInterrupted, saveLedger } from '../ledger.ts'
import { acquireLock } from '../lock.ts'
import { scopedLockPath } from '../paths.ts'

let root = ''
let savedState: string | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'autoevo-live-owner-'))
  savedState = process.env.AUTOVEVO_STATE_DIR
  process.env.AUTOVEVO_STATE_DIR = root
})
afterEach(() => {
  if (savedState === undefined) delete process.env.AUTOVEVO_STATE_DIR
  else process.env.AUTOVEVO_STATE_DIR = savedState
  rmSync(root, { recursive: true, force: true })
})

function runningTask() {
  return markTask(makeTask({ id: 'owned-task', title: 'owned', fingerprint: 'owned-fingerprint', maxAttempts: 2 }), 'running', {
    attempts: 1, workerId: 'fixture-owner',
  })
}

test('另一个新进程启动恢复时不得重置仍持有活锁的任务', async () => {
  const task = runningTask()
  const release = await acquireLock(root, 'fixture-owner', 1000, 'task-' + task.fingerprint.slice(0, 16))
  saveLedger(root, { version: 1, tasks: [task], locks: {} })
  const before = readFileSync(join(root, 'ledger.json'), 'utf8')
  try {
    const moduleUrl = pathToFileURL(join(import.meta.dir, '..', 'ledger.ts')).href
    // Bun 1.4.2 从 Bun 父进程嵌套 spawn Bun 固定约10秒；经 cmd 启动同一脚本避免执行器缺陷。
    // 被测模块、参数、环境、断言全部不变。
    const childScript = join(root, 'recover-child.ts')
    writeFileSync(childScript, `import {recoverInterrupted} from ${JSON.stringify(moduleUrl)}\nconsole.log(recoverInterrupted('fixture').tasks[0].status)\n`)
    const result = process.platform === 'win32'
      ? Bun.spawnSync(['cmd', '/c', process.execPath, '--no-env-file', childScript], {
        env: { ...process.env }, stdout: 'pipe', stderr: 'pipe',
      })
      : Bun.spawnSync([process.execPath, '--no-env-file', childScript], {
        env: { ...process.env }, stdout: 'pipe', stderr: 'pipe',
      })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString().trim()).toBe('running')
    expect(readFileSync(join(root, 'ledger.json'), 'utf8')).toBe(before)
  } finally {
    release()
  }
}, 15000)

test('死亡持有者留下的任务仍正常恢复为pending', () => {
  const task = runningTask()
  const lock = scopedLockPath(root, 'task-' + task.fingerprint.slice(0, 16))
  mkdirSync(dirname(lock), { recursive: true })
  writeFileSync(lock, JSON.stringify({ workerId: 'dead', pid: 999999, acquiredAt: new Date().toISOString() }))
  saveLedger(root, { version: 1, tasks: [task], locks: {} })
  recoverInterrupted(root)
  const recovered = loadLedger(root).tasks[0]!
  expect(recovered.status).toBe('pending')
  expect(recovered.attempts).toBe(1)
  expect(recovered.lastError).toBe('recovered after interrupted run')
})
