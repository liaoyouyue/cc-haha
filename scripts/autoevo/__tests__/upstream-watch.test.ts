import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSandboxedTestEnvironment } from '../../pr/test-environment.ts'
import { runAutoevoTaskByName } from '../dispatch-one.ts'
import * as gate from '../lib/gate.ts'
import { REPO_ROOT } from '../paths.ts'

// 这些是现有真实Git对象。测试只移动隔离remote的引用，不创建提交，不执行上游代码。
const OLD = 'cd4f50a9a9b6e6d320758de56db83790be0535d2'
const NEW = 'd62c2afe61b72c84c0268e94ba84431866d9575d'
const FORK = 'bbf9d6e3a39f5589fb5cfed4ca5933e2c3f671b3'
let home = '', remote = '', local = '', localBase = '', state = ''
let sequence = 0
const saved = { ...process.env }
let restore: Array<() => void> = []
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
function git(root: string, args: string[]) {
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', '-C', root, ...args], {
    env: process.env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  expect(r.status).toBe(0)
  return r.stdout.trim()
}
function environment(directory: string) {
  const e = createSandboxedTestEnvironment(directory, { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', AUTOVEVO_STATE_DIR: state, AUTOVEVO_REPO_ROOT: local,
    AUTOVEVO_UPSTREAM_REF: 'upstream/main', CC_HAHA_LOCAL_INDEX: 'off', TZ: 'Asia/Shanghai' })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, e)
}
beforeAll(() => {
  home = fs.mkdtempSync(join(tmpdir(), 'autoevo-p1-real-objects-'))
  remote = join(home, 'remote.git')
  local = join(home, 'local')
  state = join(home, 'bootstrap-state')
  environment(join(home, 'bootstrap-home'))
  git(home, ['clone', '--shared', '--bare', REPO_ROOT, remote])
  git(remote, ['update-ref', 'refs/heads/main', OLD])
  git(home, ['clone', '--shared', '--no-checkout', '--origin', 'upstream', remote, local])
  localBase = git(remote, ['rev-parse', OLD + '~6'])
  git(local, ['checkout', '--detach', '--quiet', localBase])
}, 60000)
beforeEach(() => {
  state = join(home, 'state-' + ++sequence)
  environment(join(home, 'home-' + sequence))
  git(remote, ['update-ref', 'refs/heads/main', OLD])
  git(local, ['checkout', '--detach', '--quiet', localBase])
}, 60000)
afterEach(() => {
  for (const fn of restore.reverse()) fn()
  restore = []
})
afterAll(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, saved)
  if (home) fs.rmSync(home, { recursive: true, force: true })
}, 60000)
function ledger() { return JSON.parse(fs.readFileSync(join(state, 'ledger.json'), 'utf8')) }
function records() {
  const dir = join(state, 'candidates')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(fs.readFileSync(join(dir, n), 'utf8'))) : []
}
function reports() {
  const dir = join(state, 'upstream-reports')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(fs.readFileSync(join(dir, n), 'utf8'))) : []
}
async function run(day = '2026-11-26', options: Record<string, any> = {}) {
  const mod = await import('../upstream-watch.ts')
  return mod.runUpstreamWatch(local, 'upstream/main', { day, ...options })
}
function data(task: any) { return task.output.data }
async function child(day: string) {
  const module = pathToFileURL(join(REPO_ROOT, 'scripts/autoevo/upstream-watch.ts')).href
  const r = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
import {runUpstreamWatch} from ${JSON.stringify(module)}
const task = await runUpstreamWatch(${JSON.stringify(local)}, 'upstream/main', {day:${JSON.stringify(day)}})
console.log(JSON.stringify({id:task.id,status:task.status}))
if(task.status !== 'completed') process.exit(1)
`], { env: process.env, stdout: 'pipe', stderr: 'pipe', timeout: 120000 })
  expect(r.exitCode).toBe(0)
  return JSON.parse(r.stdout.toString().trim())
}

test('真实入口刷新隔离缓存并保存新鲜结构化报告', async () => {
  git(remote, ['update-ref', 'refs/heads/main', NEW])
  const refsBefore = git(local, ['for-each-ref', '--format=%(refname) %(objectname)'])
  const result = await runAutoevoTaskByName('cchh-upstream-watch')
  expect(result.status).toBe('completed')
  const output = data(ledger().tasks.at(-1))
  expect(output.kind).toBe('upstream-research')
  expect(output.freshness.fresh).toBe(true)
  expect(output.freshness.stale).toBe(false)
  expect(output.upstreamSha).toBe(NEW)
  expect(output.analysis.complete).toBe(true)
  expect(output.deepResearch.status).toBe('not_run')
  expect(output.commits.some((c: any) => c.sha === NEW)).toBe(true)
  expect(git(local, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refsBefore)
  expect(reports().some(r => r.ok && r.data.reportId === output.reportId)).toBe(true)
}, 120000)

test('真实2023保留34文件和FileProvider保护区命中，不自动放行', async () => {
  git(remote, ['update-ref', 'refs/heads/main', NEW])
  const task = await run()
  expect(task.status).toBe('completed')
  const commit = data(task).commits.find((c: any) => c.sha === NEW)
  expect(commit.files.length).toBe(34)
  expect(commit.risk).toBe('high')
  expect(commit.decision).toBe('rejected')
  expect(commit.protectedMatches).toContainEqual({
    file: 'mobile/modules/cchaha-updater/android/src/main/java/app/cchaha/updater/UpdaterFileProvider.kt',
    reason: 'Provider 定制区',
  })
  expect(commit.testsExecuted).toBe(false)
  expect(records().some(c => c.candidate_id.endsWith(NEW))).toBe(false)
}, 120000)

test('只有完整持久化任务推进游标，后续只分析真实增量', async () => {
  const first = await run()
  expect(first.status).toBe('completed')
  expect(data(first).analysis.toSha).toBe(OLD)
  git(remote, ['update-ref', 'refs/heads/main', NEW])
  const second = await run('2026-11-27')
  expect(second.status).toBe('completed')
  expect(data(second).lastAnalyzedSha).toBe(OLD)
  expect(data(second).analysis.commitCount).toBe(1)
  expect(data(second).commits.map((c: any) => c.sha)).toEqual([NEW])
  expect(data(second).incrementalCommitCount).toBe(1)
}, 120000)

test('同日重启复用完成记录，跨日相同SHA不重复候选', async () => {
  const first = await run()
  const before = records().map(c => ({ id: c.candidate_id, sha: c.sha256, at: c.created_at }))
  const reportCount = reports().length
  const restarted = await child('2026-11-26')
  expect(restarted.id).toBe(first.id)
  expect(reports().length).toBe(reportCount)
  const next = await run('2026-11-27')
  expect(next.status).toBe('completed')
  expect(data(next).analysis.commitCount).toBe(0)
  expect(records().map(c => ({ id: c.candidate_id, sha: c.sha256, at: c.created_at }))).toEqual(before)
}, 120000)

test('多提交超过60个不截断，超过20个候选不静默丢失', async () => {
  const base = git(remote, ['rev-parse', OLD + '~80'])
  git(local, ['checkout', '--detach', '--quiet', base])
  const expected = git(remote, ['rev-list', base + '..' + OLD]).split(/\r?\n/)
  expect(expected.length).toBeGreaterThan(60)
  const task = await run()
  expect(task.status).toBe('completed')
  const result = data(task)
  expect(result.analysis.commitCount).toBe(expected.length)
  expect(result.commits.map((c: any) => c.sha).sort()).toEqual(expected.sort())
  expect(result.analysis.pendingCount).toBe(0)
  expect(result.triage.topCandidates.length).toBeGreaterThan(20)
  expect(result.commits.every((c: any) => /^[0-9a-f]{40}$/.test(c.sha))).toBe(true)
}, 180000)

test('断网或fetch失败明确过期且不推进原游标', async () => {
  await run()
  const progress = fs.readFileSync(join(state, 'progress.json'))
  git(remote, ['update-ref', 'refs/heads/main', NEW])
  const { runUpstreamGit } = await import('../upstream-watch.ts')
  const task = await run('2026-11-27', { git: async (cwd: string, args: string[], options: any) =>
    args.some(a => a.startsWith('+refs/heads/main:'))
      ? { code: 128, out: '', err: 'controlled_offline' }
      : runUpstreamGit(cwd, args, options) })
  expect(task.status).toBe('failed')
  expect(task.lastError).toContain('data_stale')
  const failed = reports().filter(r => !r.ok)
  expect(failed.length).toBeGreaterThan(0)
  expect(failed.every(r => r.data.freshness.stale === true && r.data.analysis.complete === false)).toBe(true)
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(1)
  expect(fs.readFileSync(join(state, 'progress.json')).equals(progress)).toBe(true)
  const recovered = await run('2026-11-27')
  expect(recovered.status).toBe('completed')
  expect(data(recovered).lastAnalyzedSha).toBe(OLD)
  expect(data(recovered).commits.map((c: any) => c.sha)).toEqual([NEW])
}, 120000)

test('Git超时不阻塞事件循环并记录stale，游标不推进', async () => {
  await run()
  const { runUpstreamGit } = await import('../upstream-watch.ts')
  let requests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => { requests++; return new Promise<Response>(() => {}) } })
  let ticks = 0
  const interval = setInterval(() => ticks++, 10)
  try {
    const task = await run('2026-11-27', { timeoutMs: 700, git: (cwd: string, args: string[], options: any) =>
      args.some(a => a.startsWith('+refs/heads/main:'))
        ? runUpstreamGit(cwd, ['-c', 'http.proxy=', ...args.map(a => a === remote ? server.url.toString() : a)], options)
        : runUpstreamGit(cwd, args, options) })
    expect(task.status).toBe('failed')
    expect(requests).toBeGreaterThan(0)
    expect(task.lastError).toContain('data_stale')
    expect(task.lastError).toContain('git_timeout')
    expect(reports().filter(r => !r.ok).every(r => r.data.freshness.stale && r.data.error.phase === 'fetch')).toBe(true)
    expect(ticks).toBeGreaterThan(3)
    expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(1)
  } finally {
    clearInterval(interval)
    server.stop(true)
  }
}, 120000)

test('取消后的获取必须标记过期且没有成功游标', async () => {
  const signal = AbortSignal.abort()
  const task = await run('2026-11-26', { signal })
  expect(task.status).toBe('failed')
  expect(task.lastError).toContain('data_stale')
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(0)
}, 30000)

test('远端历史重写不推进游标也不生成候选', async () => {
  await run()
  const before = records().map(c => c.sha256).sort()
  git(remote, ['update-ref', 'refs/heads/main', FORK])
  const task = await run('2026-11-27')
  expect(task.status).toBe('failed')
  expect(task.lastError).toContain('remote_history_rewritten')
  expect(records().map(c => c.sha256).sort()).toEqual(before)
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(1)
}, 120000)

test('Git文件查询中途失败不能被当作零文件或低风险成功', async () => {
  const { runUpstreamGit } = await import('../upstream-watch.ts')
  const task = await run('2026-11-26', { git: (cwd: string, args: string[], options: any) =>
    args[0] === 'diff-tree' ? Promise.resolve({ code: 128, out: '', err: 'controlled_object_read_error' })
      : runUpstreamGit(cwd, args, options) })
  expect(task.status).toBe('failed')
  expect(task.lastError).toContain('git_query_failed')
  expect(records().length).toBe(0)
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(0)
}, 120000)

test('候选部分写入失败后新进程恢复，不丢提交或重复入库', async () => {
  const original = gate.registerCandidate
  let written = false
  const spy = spyOn(gate, 'registerCandidate').mockImplementation((candidate, options) => {
    if (written) throw new Error('controlled_candidate_write_failure')
    written = true
    return original(candidate, options)
  })
  restore.push(() => spy.mockRestore())
  const failed = await run()
  expect(failed.status).toBe('failed')
  expect(records().length).toBe(1)
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(0)
  const preserved = records()[0]
  spy.mockRestore()
  const restarted = await child('2026-11-26')
  expect(restarted.id).toBe(failed.id)
  const all = records()
  expect(all.length).toBeGreaterThan(1)
  expect(new Set(all.map(c => c.candidate_id)).size).toBe(all.length)
  expect(new Set(all.map(c => c.sha256)).size).toBe(all.length)
  expect(all.find(c => c.candidate_id === preserved.candidate_id)).toEqual(preserved)
  const completed = ledger().tasks.find((t: any) => t.id === failed.id)
  expect(data(completed).analysis.complete).toBe(true)
  expect(data(completed).analysis.toSha).toBe(OLD)
}, 180000)

test('完整报告无法持久化不得推进游标，恢复后同SHA不重复候选', async () => {
  const original = fs.writeFileSync
  const spy = spyOn(fs, 'writeFileSync').mockImplementation(((path: any, ...args: any[]) => {
    if (String(path).replace(/\\/g, '/').includes('/upstream-reports/')) throw new Error('controlled_report_disk_failure')
    return (original as any)(path, ...args)
  }) as any)
  restore.push(() => spy.mockRestore())
  const failed = await run()
  expect(failed.status).toBe('failed')
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(0)
  const before = records()
  spy.mockRestore()
  const done = await run()
  expect(done.status).toBe('completed')
  expect(records()).toEqual(before)
  expect(reports().some(r => r.ok && r.data.reportId === data(done).reportId)).toBe(true)
}, 180000)

test('既有报告候选按完整SHA去重，rejected不误当已有候选', async () => {
  const first = await run()
  const chosen = data(first).triage.topCandidates[0]
  const rejected = data(first).triage.rejected[0]
  expect(chosen).toBeDefined()
  expect(rejected).toBeDefined()
  // 新状态只有旧格式的候选包，没有P1完成游标。
  state = join(home, 'legacy-state-' + sequence)
  process.env.AUTOVEVO_STATE_DIR = state
  const payload = JSON.stringify({ upstream: OLD, topCandidates: [{ sha: chosen.sha.slice(0, 12) }], rejected: [{ sha: rejected.sha }] })
  const legacy = gate.registerCandidate({ candidate_id: 'upstream-triage-legacy', sha256: sha(payload),
    repo_version: FORK, deploy_relative_path: 'reports/legacy.json', payload })
  const task = await run()
  expect(task.status).toBe('completed')
  expect(data(task).commits.find((c: any) => c.sha === chosen.sha).knownCandidateIds).toContain(legacy.candidate_id)
  expect(data(task).commits.find((c: any) => c.sha === rejected.sha).knownCandidateIds).toEqual([])
  expect(records().filter(c => JSON.parse(c.payload).sha === chosen.sha).length).toBe(0)
  expect(records().find(c => c.candidate_id === legacy.candidate_id)).toEqual(legacy)
}, 180000)

test('已完成报告证据损坏必须停止，不能悄悄退回旧游标', async () => {
  const first = await run()
  fs.writeFileSync(join(state, 'upstream-reports', data(first).reportId + '.json'), '{"corrupt":true}\n')
  const task = await run('2026-11-27')
  expect(task.status).toBe('failed')
  expect(task.lastError).toContain('cursor_evidence_invalid')
  expect(ledger().tasks.filter((t: any) => t.status === 'completed').length).toBe(1)
}, 120000)

for (const mode of ['timeout', 'cancel'] as const) test('Git子进程树持续挂起时仍能限时返回:' + mode, async () => {
  const { runUpstreamGit } = await import('../upstream-watch.ts')
  const controller = new AbortController()
  let requests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => {
    requests++
    if (mode === 'cancel') controller.abort()
    return new Promise<Response>(() => {})
  } })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const limit = new Promise<{ code: number; err: string }>(resolve => {
      timer = setTimeout(() => resolve({ code: -2, err: 'test_bound_exceeded' }), 6000)
    })
    const result = await Promise.race([runUpstreamGit(local, ['-c', 'http.proxy=', 'ls-remote', server.url.toString()], {
      timeoutMs: mode === 'timeout' ? 700 : 15000, signal: controller.signal,
    }), limit])
    expect(requests).toBeGreaterThan(0)
    expect(result.err).toBe(mode === 'timeout' ? 'git_timeout' : 'git_cancelled')
    expect(result.code).not.toBe(0)
  } finally {
    clearTimeout(timer)
    server.stop(true)
  }
}, 15000)
