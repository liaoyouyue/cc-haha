import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSandboxedTestEnvironment } from '../../pr/test-environment.ts'
import { recoverAutoevoOnce, isAutoevoTaskName, dayBucket, runAutoevoTaskByName } from '../dispatch-one.ts'
import { loadLedger, makeTask, markTask, saveLedger, upsertTask, taskFingerprint } from '../ledger.ts'
import { listExperiences, recordExperience } from '../experience.ts'
import { candidatesDir, registerCandidate } from '../lib/gate.ts'
import { REPO_ROOT } from '../paths.ts'

const saved = process.env.AUTOVEVO_STATE_DIR
afterEach(() => {
  if (saved === undefined) delete process.env.AUTOVEVO_STATE_DIR
  else process.env.AUTOVEVO_STATE_DIR = saved
})

test('recognises exactly the two autoevo task names', () => {
  expect(isAutoevoTaskName('cchh-self-check')).toBe(true)
  expect(isAutoevoTaskName('cchh-upstream-watch')).toBe(true)
  expect(isAutoevoTaskName('daily-report')).toBe(false)
  expect(isAutoevoTaskName(undefined)).toBe(false)
})

test('recovery runs once per process and leaves later running tasks alone', () => {
  const state = mkdtempSync(join(tmpdir(), 'autoevo-recover-once-'))
  process.env.AUTOVEVO_STATE_DIR = state
  try {
    const base = loadLedger('ignored')
    const crashed = markTask(makeTask({ id: 'crashed', title: 'crashed', fingerprint: 'fp-crashed', maxAttempts: 2 }), 'running', { workerId: 'dead', attempts: 1 })
    saveLedger('ignored', upsertTask(base, crashed))

    expect(recoverAutoevoOnce('probe-root-' + state)).toBe(true)
    expect(loadLedger('ignored').tasks.find(t => t.id === 'crashed')?.status).toBe('pending')

    // A task started after startup must not be reset by another dispatch.
    const liveLedger = loadLedger('ignored')
    const live = markTask(makeTask({ id: 'live', title: 'live', fingerprint: 'fp-live', maxAttempts: 2 }), 'running', { workerId: 'worker', attempts: 1 })
    saveLedger('ignored', upsertTask(liveLedger, live))

    expect(recoverAutoevoOnce('probe-root-' + state)).toBe(false)
    expect(loadLedger('ignored').tasks.find(t => t.id === 'live')?.status).toBe('running')
  } finally {
    rmSync(state, { recursive: true, force: true })
  }
})


test('day bucket keeps same-day dedup and lets the task re-run next day', () => {
  const input = (day: string) => ({ source: 'health', upstreamRef: 'upstream/main', day })
  const day1 = '2026-11-25'
  const day2 = '2026-11-26'
  // Same day, same content: identical fingerprint (dedup holds, restart-safe).
  expect(taskFingerprint('cchh-self-check', input(day1)))
    .toBe(taskFingerprint('cchh-self-check', input(day1)))
  // Next day: different fingerprint even though content is unchanged.
  expect(taskFingerprint('cchh-self-check', input(day1)))
    .not.toBe(taskFingerprint('cchh-self-check', input(day2)))
  // Bucket is local-time and day-shaped.
  expect(dayBucket(new Date(2026, 10, 25, 9, 17, 0))).toBe('2026-11-25')
  expect(dayBucket(new Date(2026, 0, 5, 0, 3, 0))).toBe('2026-01-05')
})

let fixtureHome: string | undefined
let fixtureEnv: NodeJS.ProcessEnv | undefined
let homedirSpy: ReturnType<typeof spyOn> | undefined

afterEach(() => {
  setSystemTime()
  homedirSpy?.mockRestore()
  homedirSpy = undefined
  if (fixtureEnv) {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, fixtureEnv)
    fixtureEnv = undefined
  }
  if (fixtureHome) rmSync(fixtureHome, { recursive: true, force: true })
  fixtureHome = undefined
})

function executionFixture() {
  fixtureHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'autoevo-dispatch-execution-')))
  const repo = join(fixtureHome, 'repo')
  const state = join(fixtureHome, 'state')
  const cliDir = join(repo, 'scripts', 'issue-router')
  mkdirSync(state, { recursive: true })
  fixtureEnv = { ...process.env }
  const environment = createSandboxedTestEnvironment(fixtureHome, {
    AUTOVEVO_STATE_DIR: state,
    AUTOVEVO_REPO_ROOT: repo,
    AUTOVEVO_UPSTREAM_REF: 'upstream/main',
    CC_HAHA_LOCAL_INDEX: 'off',
    TZ: 'Asia/Shanghai',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  homedirSpy = spyOn(os, 'homedir').mockReturnValue(fixtureHome)

  // Git 数据源只读现有提交对象；临时工作区不创建提交、不访问网络。
  const git = spawnSync('git', ['clone', '--shared', '--no-checkout', '--origin', 'upstream', REPO_ROOT, repo], {
    encoding: 'utf8', env: { ...environment, GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1' },
    windowsHide: true, timeout: 30000,
  })
  expect(git.status).toBe(0)
  // 上游 main 指到一个浅层历史提交：与 upstream-watch 测试同规模，
  // 避免 alternates 大对象库的全量抓取把夹具 fetch 拖慢撞超时。
  const pivot = spawnSync('git', ['rev-parse', 'cd4f50a9a9b6e6d320758de56db83790be0535d2~6'], {
    encoding: 'utf8', env: { ...environment, GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1' },
  })
  expect(pivot.status).toBe(0)
  const move = spawnSync('git', ['-C', repo, 'update-ref', 'refs/remotes/upstream/main', pivot.stdout.trim()], {
    encoding: 'utf8', env: { ...environment, GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1' },
    windowsHide: true,
  })
  expect(move.status).toBe(0)
  mkdirSync(cliDir, { recursive: true })
  // CLI 是外部边界夹具；dispatcher、数据源包装、引擎和持久账本均使用真实实现。
  writeFileSync(join(cliDir, 'cli.ts'), `
import { appendFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
const root = resolve(import.meta.dir, '..', '..')
appendFileSync(join(root, 'health-calls.jsonl'), JSON.stringify({ pid: process.pid }) + '\\n')
console.log(JSON.stringify(existsSync(join(root, 'source-fails'))
  ? { ok: false, error: { code: 'fixture_failure' } }
  : { ok: true, result: { issues: [], runs: [] } }))
`)
  const calls = () => {
    const file = join(repo, 'health-calls.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0
  }
  const runBoth = async () => {
    for (const name of ['cchh-self-check', 'cchh-upstream-watch']) {
      expect((await runAutoevoTaskByName(name)).status).toBe('completed')
    }
  }
  return { repo, state, calls, runBoth }
}

test('真实执行跨日后重新检查，同日新进程去重且历史和候选经验保持', async () => {
  const f = executionFixture()
  const firstDay = new Date(2026, 10, 25, 23, 59, 5)
  setSystemTime(firstDay)
  const historical = markTask(makeTask({
    id: 'historical-task', title: 'historical', fingerprint: 'historical-fingerprint', maxAttempts: 2,
  }), 'completed', { attempts: 1, output: { historical: true } })
  saveLedger(f.repo, upsertTask(loadLedger(f.repo), historical))
  recordExperience(f.repo, {
    id: 'historical-experience', fingerprint: historical.fingerprint, topic: 'self-check',
    taskTitle: 'cchh-self-check', summary: '保留这条历史经验', outcome: 'success',
    createdAt: firstDay.toISOString(), evidence: [historical.id],
  })
  const payload = 'unchanged candidate'
  const candidate = registerCandidate({
    candidate_id: 'historical-candidate', sha256: createHash('sha256').update(payload).digest('hex'),
    repo_version: 'fixture', deploy_relative_path: 'reports/fixture.txt', payload,
  })
  const candidateFile = join(candidatesDir(), candidate.sha256 + '.json')
  const candidateBefore = readFileSync(candidateFile, 'utf8')

  await f.runBoth()
  const dayOne = loadLedger(f.repo)
  const ledgerBefore = readFileSync(join(f.state, 'ledger.json'), 'utf8')
  const experienceBefore = readFileSync(join(f.state, 'experience.jsonl'), 'utf8')
  expect(dayOne.tasks.length).toBe(3)
  expect(f.calls()).toBe(1)
  await f.runBoth()
  expect(f.calls()).toBe(1)
  expect(readFileSync(join(f.state, 'ledger.json'), 'utf8')).toBe(ledgerBefore)

  // 真正启动新 Bun 进程，读取同一临时账本；不重启桌面端。
  const dispatchUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'autoevo', 'dispatch-one.ts')).href
  const child = spawnSync(process.execPath, ['--no-env-file', '-e', `
import { setSystemTime } from 'bun:test'
import { runAutoevoTaskByName } from ${JSON.stringify(dispatchUrl)}
setSystemTime(new Date(${JSON.stringify(firstDay.toISOString())}))
for (const name of ['cchh-self-check', 'cchh-upstream-watch']) {
  const result = await runAutoevoTaskByName(name)
  if (result.status !== 'completed') throw new Error(JSON.stringify(result))
}
console.log('restart-dedup-ok')
`], { env: { ...process.env }, encoding: 'utf8', timeout: 20000 })
  expect(child.status).toBe(0)
  expect(child.stdout.trim()).toBe('restart-dedup-ok')
  expect(f.calls()).toBe(1)
  expect(readFileSync(join(f.state, 'ledger.json'), 'utf8')).toBe(ledgerBefore)
  expect(readFileSync(join(f.state, 'experience.jsonl'), 'utf8')).toBe(experienceBefore)

  setSystemTime(new Date(2026, 10, 26, 0, 0, 5))
  await f.runBoth()
  const nextDay = loadLedger(f.repo)
  expect(nextDay.tasks.length).toBe(5)
  expect(f.calls()).toBe(2)
  for (const old of dayOne.tasks) expect(nextDay.tasks.find(t => t.id === old.id)).toEqual(old)
  const current = nextDay.tasks.filter(t => !dayOne.tasks.some(old => old.id === t.id))
  expect(current.map(t => t.title).sort()).toEqual(['cchh-self-check', 'cchh-upstream-watch'])
  expect(current.every(t => t.status === 'completed' && t.attempts === 1)).toBe(true)
  const health = current.find(t => t.title === 'cchh-self-check')!
  expect((health.output as any).data.priorFindings).toContain('保留这条历史经验')
  expect(listExperiences(f.repo).length).toBe(5)
  expect(registerCandidate({ ...candidate, candidate_id: 'duplicate-after-midnight' }).candidate_id).toBe(candidate.candidate_id)
  expect(readdirSync(candidatesDir()).length).toBe(1)
  expect(readFileSync(candidateFile, 'utf8')).toBe(candidateBefore)
}, 180000)

test('同日失败用尽次数后仍可重试，并把失败经验传给成功任务', async () => {
  const f = executionFixture()
  setSystemTime(new Date(2026, 10, 25, 9, 17, 5))
  const marker = join(f.repo, 'source-fails')
  writeFileSync(marker, 'fixture failure')
  const failed = await runAutoevoTaskByName('cchh-self-check')
  expect(failed.status).toBe('failed')
  expect(failed.attempts).toBe(2)
  expect(f.calls()).toBe(2)
  const previous = loadLedger(f.repo).tasks[0]!
  unlinkSync(marker)
  const retried = await runAutoevoTaskByName('cchh-self-check')
  expect(retried.status).toBe('completed')
  expect(retried.attempts).toBe(1)
  expect(f.calls()).toBe(3)
  const tasks = loadLedger(f.repo).tasks
  expect(tasks.length).toBe(1)
  expect(tasks[0]!.id).toBe(previous.id)
  expect(tasks[0]!.fingerprint).toBe(previous.fingerprint)
  expect((tasks[0]!.output as any).data.priorFindings.length).toBe(2)
  expect(listExperiences(f.repo).map(e => e.outcome)).toEqual(['failure', 'failure', 'success'])
}, 15000)

test('自动计时器跨日触发两个真实任务而不是只复用完成状态', async () => {
  const f = executionFixture()
  setSystemTime(new Date(2026, 10, 25, 23, 59, 5))
  const { CronService } = await import('../../../src/server/services/cronService.ts')
  const { CronScheduler } = await import('../../../src/server/services/cronScheduler.ts')
  const { migrationMaintenance } = await import('../../../src/server/migrationMaintenance.ts')
  const cron = new CronService()
  for (const name of ['cchh-self-check', 'cchh-upstream-watch']) {
    await cron.createTask({
      name, cron: '* * * * *', prompt: 'isolated autoevo acceptance', recurring: true,
      folderPath: f.repo, notification: { enabled: false, channels: [] },
    })
  }
  // 只缩短本测试进程的轮询间隔；不替换调度器、dispatcher 或任务引擎。
  const originalInterval = globalThis.setInterval
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: any, _ms: any, ...args: any[]) =>
    originalInterval(callback, 25, ...args)) as typeof setInterval)
  const scheduler = new CronScheduler(cron)
  const waitForCompleted = async (count: number) => {
    const deadline = performance.now() + 60000
    while (performance.now() < deadline) {
      if (loadLedger(f.repo).tasks.filter(t => t.status === 'completed').length === count) return
      await Bun.sleep(20)
    }
    expect(loadLedger(f.repo).tasks.filter(t => t.status === 'completed').length).toBe(count)
  }
  try {
    scheduler.start()
    await waitForCompleted(2)
    expect(f.calls()).toBe(1)
    setSystemTime(new Date(2026, 10, 26, 0, 0, 5))
    await waitForCompleted(4)
    expect(f.calls()).toBe(2)
    expect((await cron.listTasks()).every(t => t.lastFiredAt === new Date().toISOString())).toBe(true)
    expect(listExperiences(f.repo).length).toBe(4)
  } finally {
    // 此处只清理隔离测试调度器；没有桌面端进程或通用任务子进程。
    scheduler.stop()
    interval.mockRestore()
    await migrationMaintenance.drain()
    migrationMaintenance.resetForTests()
  }
}, 180000)
