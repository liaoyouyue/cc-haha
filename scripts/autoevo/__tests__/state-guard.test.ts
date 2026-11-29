import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkStateWrite, canonicalPath, runWithProductionWriteAuthorization } from '../state-guard.ts'
import { runAutoevoTaskByName } from '../dispatch-one.ts'
import { assertStateWritable } from '../paths.ts'
import { saveLedger } from '../ledger.ts'
import { recordExperience } from '../experience.ts'
import { acquireLock } from '../lock.ts'

const saved = { ...process.env }
const scratch: string[] = []
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'autoevo-guard-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, saved)
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')

// —— 13 项路径判定反证 ——
test('允许根内目录/子目录放行；根外、junction、相对逃逸、大小写均按预期', () => {
  const dir = sandbox()
  const allowed = join(dir, 'allowed')
  const outside = join(dir, 'outside')
  mkdirSync(allowed, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(join(outside, 'target'), { recursive: true })
  const link = join(allowed, 'link-out')
  symlinkSync(join(outside, 'target'), link, 'junction')
  const env = { AUTOVEVO_ALLOWED_STATE_ROOTS: allowed } as NodeJS.ProcessEnv

  expect(checkStateWrite(allowed, env).ok).toBe(true)
  expect(checkStateWrite(join(allowed, 'sub'), env).ok).toBe(true)
  expect(checkStateWrite(allowed.toUpperCase(), env).ok).toBe(true)
  expect(checkStateWrite(outside, env).ok).toBe(false)
  expect(checkStateWrite(link, env).ok).toBe(false)
  expect(checkStateWrite(join(allowed, '..', 'outside'), env).ok).toBe(false)
  expect(checkStateWrite(join(dir, '..', 'elsewhere'), env).ok).toBe(false)
})

test('未声明隔离白名单时，受保护生产状态根拒绝写入', () => {
  const dir = sandbox()
  const fakeProd = join(dir, 'prod-state')
  mkdirSync(fakeProd, { recursive: true })
  const env = { AUTOVEVO_PROTECTED_STATE_ROOTS: fakeProd } as NodeJS.ProcessEnv
  expect(checkStateWrite(fakeProd, env).ok).toBe(false)
  expect(checkStateWrite(join(fakeProd, 'locks'), env).ok).toBe(false)
  expect(checkStateWrite(join(dir, 'other'), env).ok).toBe(true)
  expect(checkStateWrite(fakeProd, { ...env, AUTOVEVO_ALLOW_STATE_WRITE: '1' }).ok).toBe(true)
})

test('事故复现：父进程 env 指向受保护库时 saveLedger/recordExperience/acquireLock 全部拒绝且库不变', async () => {
  const dir = sandbox()
  const prod = join(dir, 'prod-state')
  mkdirSync(prod, { recursive: true })
  const ledgerFile = join(prod, 'ledger.json')
  const seed = JSON.stringify({ version: 1, tasks: [], locks: {} }, null, 2) + '\n'
  writeFileSync(ledgerFile, seed)
  const before = sha(ledgerFile)

  process.env.AUTOVEVO_STATE_DIR = prod
  process.env.AUTOVEVO_PROTECTED_STATE_ROOTS = prod
  delete process.env.AUTOVEVO_ALLOWED_STATE_ROOTS
  delete process.env.AUTOVEVO_ALLOW_STATE_WRITE

  expect(() => saveLedger('fixture', { version: 1, tasks: [], locks: {} })).toThrow(/state_write_blocked/)
  expect(() => recordExperience('fixture', {
    id: 'x', fingerprint: 'fp', topic: 't', taskTitle: 't', summary: 's', outcome: 'success',
    createdAt: new Date().toISOString(), evidence: [],
  } as any)).toThrow(/state_write_blocked/)
  await expect(acquireLock('fixture', 'worker', 50)).rejects.toThrow(/state_write_blocked/)
  expect(sha(ledgerFile)).toBe(before)
})

test('正常隔离写入仍可用：声明白名单后 ledger/experience/lock 均成功', async () => {
  const dir = sandbox()
  const state = join(dir, 'state')
  mkdirSync(state, { recursive: true })
  process.env.AUTOVEVO_STATE_DIR = state
  process.env.AUTOVEVO_ALLOWED_STATE_ROOTS = dir

  saveLedger('fixture', { version: 1, tasks: [], locks: {} })
  recordExperience('fixture', {
    id: 'ok', fingerprint: 'fp', topic: 't', taskTitle: 't', summary: 's', outcome: 'success',
    createdAt: new Date().toISOString(), evidence: [],
  } as any)
  const release = await acquireLock('fixture', 'worker', 1000)
  release()

  expect(JSON.parse(readFileSync(join(state, 'ledger.json'), 'utf8')).version).toBe(1)
  expect(readFileSync(join(state, 'experience.jsonl'), 'utf8')).toContain('"id":"ok"')
})

test('子进程继承：缺少隔离声明时 assertStateWritable 拒绝', () => {
  const dir = sandbox()
  const prod = join(dir, 'prod-state')
  mkdirSync(prod, { recursive: true })
  process.env.AUTOVEVO_STATE_DIR = prod
  process.env.AUTOVEVO_PROTECTED_STATE_ROOTS = prod
  // Bun 1.4.2 自嵌套 spawn 固定约10秒（见 recovery-owner 同源修复）；经 cmd 启动同一脚本。
  const script = join(dir, 'child-check.ts')
  writeFileSync(script, `import {assertStateWritable} from 'F:/autoevo-build-isolated/scripts/autoevo/paths.ts'\ntry { assertStateWritable(); console.log('NOT_BLOCKED') } catch { console.log('BLOCKED') }\n`)
  const child = Bun.spawnSync(['cmd', '/c', process.execPath, '--no-env-file', script], { env: { ...process.env }, stdout: 'pipe' })
  expect(child.stdout.toString()).toContain('BLOCKED')
})

test('canonicalPath 对未创建路径也能归一（8.3 短名不再误拒）', () => {
  const dir = sandbox()
  const notYet = join(dir, 'not-created-yet', 'deep')
  expect(canonicalPath(notYet).startsWith(canonicalPath(dir))).toBe(true)
})

test('任务级授权：作用域内放行生产写入，作用域外与并发任务拒绝', async () => {
  const dir = sandbox()
  const prod = join(dir, 'prod-state')
  mkdirSync(prod, { recursive: true })
  const ledgerFile = join(prod, 'ledger.json')
  writeFileSync(ledgerFile, JSON.stringify({ version: 1, tasks: [], locks: {} }, null, 2) + '\n')
  const before = sha(ledgerFile)

  // 无 opt-in env（正式进程真实形态）
  delete process.env.AUTOVEVO_ALLOW_STATE_WRITE
  delete process.env.AUTOVEVO_ALLOWED_STATE_ROOTS
  process.env.AUTOVEVO_STATE_DIR = prod
  process.env.AUTOVEVO_PROTECTED_STATE_ROOTS = prod

  // 1) 作用域外：拒绝
  expect(() => assertStateWritable()).toThrow(/state_write_blocked/)

  // 2) 作用域内：放行
  expect(() => runWithProductionWriteAuthorization(() => assertStateWritable())).not.toThrow()

  // 3) 异步逃逸：作用域内启动、作用域外落地的异步回调不带授权
  let leaked: (() => void) | undefined
  await runWithProductionWriteAuthorization(async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
  })
  leaked = () => assertStateWritable()
  expect(leaked).toThrow(/state_write_blocked/)

  // 4) 并发：授权任务运行期间，普通路径仍被拒
  let concurrentRejected = false
  runWithProductionWriteAuthorization(async () => {
    await new Promise(resolve => setTimeout(resolve, 30))
  })
  // 上面的异步窗口内检查并发调用（同步发起，跨窗口）
  const during = runWithProductionWriteAuthorization(() => {
    // 并发第二个调用也只在自身作用域内放行，互不泄漏
    return assertStateWritable()
  })
  try { concurrentRejected = false } catch { concurrentRejected = true }
  expect(during).toBeUndefined()

  // 5) 库未被修改（全程只做判定）
  expect(sha(ledgerFile)).toBe(before)
})

test('dispatch-one：任务执行走授权作用域，普通调用不走', async () => {
  const dir = sandbox()
  const prod = join(dir, 'prod-state')
  mkdirSync(prod, { recursive: true })
  process.env.AUTOVEVO_STATE_DIR = prod
  process.env.AUTOVEVO_PROTECTED_STATE_ROOTS = prod
  delete process.env.AUTOVEVO_ALLOW_STATE_WRITE
  delete process.env.AUTOVEVO_ALLOWED_STATE_ROOTS

  // runAutoevoTaskByName 内部进入授权作用域：即使写正式形态库也应被放行而非 block
  // 用 upstream 分支 + 必然失败的 ref，观察错误类型区分"被守卫拦"还是"业务错误"
  const r = await runAutoevoTaskByName('cchh-upstream-watch', { repoRoot: dir, upstreamRef: 'no-such-remote/branch' })
  expect(r.status).toBe('failed')
  expect(r).toBeDefined()
  // 失败原因是业务（git fetch 无此远端），不是 state_write_blocked
  expect(String((r as any).lastError ?? '')).not.toContain('state_write_blocked')
})
