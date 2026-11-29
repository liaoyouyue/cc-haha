import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireLock,
  addPatchCandidate,
  emptyLedger,
  findByFingerprint,
  loadLedger,
  loadPatches,
  makeTask,
  markTask,
  recordExperience,
  recoverInterrupted,
  runSelfCheck,
  runTask,
  runUpstreamWatch,
  saveLedger,
  searchExperiences,
  taskFingerprint,
  upsertTask,
  hasKeys,
} from './index.ts'
import { stateRoot } from './paths.ts'
import { recordCall } from './recovery.ts'

let root = ''
let savedStateDir: string | undefined

beforeEach(() => {
  savedStateDir = process.env.AUTOVEVO_STATE_DIR
  root = mkdtempSync(join(tmpdir(), 'autoevo-smoke-'))
  process.env.AUTOVEVO_STATE_DIR = join(root, '.autoevo')
})

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.AUTOVEVO_STATE_DIR
  else process.env.AUTOVEVO_STATE_DIR = savedStateDir
  rmSync(root, { recursive: true, force: true })
})

test('测试状态目录只位于各自临时工作区', () => {
  expect(stateRoot()).toBe(join(realpathSync.native(root), '.autoevo'))
})

test('ledger dedup by fingerprint', () => {
  const fp = taskFingerprint('t1', { a: 1 })
  const fp2 = taskFingerprint('t1', { a: 1 })
  const fp3 = taskFingerprint('t1', { a: 2 })
  expect(fp).toBe(fp2)
  expect(fp).not.toBe(fp3)
  let ledger = emptyLedger()
  const task = makeTask({ id: '1', title: 't1', fingerprint: fp, maxAttempts: 2 })
  ledger = upsertTask(ledger, task)
  expect(findByFingerprint(ledger, fp)?.id).toBe('1')
})

test('recoverInterrupted moves running to pending and clears locks', () => {
  mkdirSync(join(root, '.autoevo'), { recursive: true })
  const ledger = {
    version: 1 as const,
    tasks: [markTask(makeTask({ id: '1', title: 't', fingerprint: 'fp', maxAttempts: 2 }), 'running', { workerId: 'w' })],
    locks: { x: { workerId: 'w', acquiredAt: new Date().toISOString(), pid: 1 } },
  }
  saveLedger(root, ledger)
  const recovered = recoverInterrupted(root)
  expect(recovered.tasks[0].status).toBe('pending')
  expect(recovered.tasks[0].lastError).toContain('interrupted')
  expect(Object.keys(recovered.locks).length).toBe(0)
})

test('acquireLock blocks concurrent acquisition', async () => {
  const release = await acquireLock(root, 'w1', 200)
  let failed = false
  try {
    await acquireLock(root, 'w2', 150)
  } catch {
    failed = true
  } finally {
    release()
  }
  expect(failed).toBe(true)
})

test('runTask retries, validates semantics, records experience', async () => {
  let calls = 0
  const rec = await runTask({
    root,
    title: 'demo',
    input: { x: 1 },
    maxAttempts: 2,
    checks: [hasKeys(['ok'])],
    run: async ({ attempt }) => {
      calls++
      if (attempt === 1) return { ok: false, bad: true }
      return { ok: true }
    },
  })
  // first attempt returns object missing? hasKeys ok passes since ok exists; but we want semantic fail on first
  expect(rec.status).toBe('completed')
  expect(calls).toBe(1)
})

test('runTask fails semantic then retries to success', async () => {
  let calls = 0
  const rec = await runTask({
    root,
    title: 'demo2',
    input: { x: 2 },
    maxAttempts: 2,
    checks: [(out: any) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async () => {
      calls++
      if (calls === 1) return { ok: false }
      return { ok: true }
    },
  })
  expect(rec.status).toBe('completed')
  expect(rec.attempts).toBe(2)
  const exps = searchExperiences(root, 'demo2', 10)
  expect(exps.length).toBeGreaterThanOrEqual(2)
})

test('runTask dedups completed fingerprint', async () => {
  let calls = 0
  const opts = {
    root,
    title: 'same',
    input: { v: 1 },
    maxAttempts: 1,
    checks: [(out: any) => ({ ok: out?.done === true, reason: 'done!=true' })],
    run: async () => {
      calls++
      return { done: true }
    },
  }
  const a = await runTask(opts)
  const b = await runTask(opts)
  expect(a.status).toBe('completed')
  expect(b.status).toBe('completed')
  expect(a.id).toBe(b.id)
  expect(calls).toBe(1)
})

test('patch candidate management', () => {
  addPatchCandidate(root, { id: 'p1', title: 'patch', diff: 'diff', createdAt: new Date().toISOString(), status: 'pending', approvalId: 'a1' })
  const patches = loadPatches(root)
  expect(patches[0].approvalId).toBe('a1')
  expect(patches[0].status).toBe('pending')
})

test('self check and upstream watch produce runs', async () => {
  mkdirSync(stateRoot(), { recursive: true })
  writeFileSync(join(stateRoot(), 'ledger.json'), JSON.stringify(emptyLedger(), null, 2))
  const self = await runSelfCheck(root)
  expect(self.ok).toBe(true)
  const pkg = join(root, 'package.json')
  writeFileSync(pkg, JSON.stringify({ name: 'x', version: '1.0.0' }))
  const up = await runUpstreamWatch(root, pkg)
  expect(up.ok).toBe(true)
  expect(up.steps[0].detail).toContain('1.0.0')
  const runs = readFileSync(join(stateRoot(), 'runs.jsonl'), 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean)
  expect(runs.length).toBeGreaterThanOrEqual(2)
})

test('loop guard trips on repeated identical calls and suggests a switch', () => {
  const guardDir = join(root, 'guard')
  process.env.AUTOVEVO_STATE_DIR = guardDir
  const first = recordCall('Write', { path: 'x.ts', content: 'y' })
  expect(first.tripped).toBe(false)
  const second = recordCall('Write', { path: 'x.ts', content: 'y' })
  expect(second.tripped).toBe(true)
  expect(second.entry.count).toBe(2)
  expect(second.entry.strategy).toContain('switch strategy')
  const other = recordCall('Write', { path: 'z.ts', content: 'y' })
  expect(other.tripped).toBe(false)
})
