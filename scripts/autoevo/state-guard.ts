import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * 状态写入守卫。
 *
 * 事故（2026-11-27）：诊断脚本只把隔离 env 传给子进程，父进程的 saveLedger 仍写
 * process.env.AUTOVEVO_STATE_DIR 指向的正式库 F:\autoevo-state，覆盖了真实任务历史。
 * 根因：paths.ts 的 *_path(root) 全部忽略 root，只认 env；调用方误以为传 root 就隔离了。
 *
 * 本守卫在写入前强制校验目标状态根：
 *  1. 若声明了 AUTOVEVO_ALLOWED_STATE_ROOTS，目标必须落在其中（隔离沙箱用）；
 *  2. 否则目标不得命中受保护的生产状态根（默认 F:\autoevo-state，可用
 *     AUTOVEVO_PROTECTED_STATE_ROOTS 覆盖），除非显式设置 AUTOVEVO_ALLOW_STATE_WRITE=1；
 *  3. 路径按 realpath 归一（逐级解析已存在祖先，兼容未创建目录与 8.3 短名），
 *     Windows 统一小写，防大小写/junction/.. 逃逸。
 */

const DEFAULT_PROTECTED = ['F:\\autoevo-state']

/**
 * 任务级显式授权（调度 Worker 内部可信调用链）：只有 dispatch-one 在执行
 * autoevo 调度任务时进入此作用域，普通会话/工具调用永不进入。
 * 用 AsyncLocalStorage 而非改共享 process.env，避免并发授权泄漏。
 */
const taskAuthorization = new AsyncLocalStorage<{ productionWriteAllowed: boolean }>()

/** 仅 dispatch-one 调用：在作用域内执行一个持生产写授权的 autoevo 任务。 */
export function runWithProductionWriteAuthorization<T>(fn: () => T): T {
  return taskAuthorization.run({ productionWriteAllowed: true }, fn)
}

function isProductionWriteAuthorized(): boolean {
  return taskAuthorization.getStore()?.productionWriteAllowed === true
}

/** 逐级 realpath：对尚未创建的路径，解析最近的已存在祖先再拼回剩余段。 */
export function canonicalPath(p: string): string {
  let abs = isAbsolute(p) ? resolve(p) : resolve(process.cwd(), p)
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = realpathSync.native(cur)
      abs = tail.length ? join(real, ...tail.slice().reverse()) : real
      break
    } catch {
      const parent = dirname(cur)
      if (parent === cur) break
      tail.push(basename(cur))
      cur = parent
    }
  }
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function isInside(candidate: string, allowed: string): boolean {
  const c = canonicalPath(candidate)
  const a = canonicalPath(allowed)
  const sep = process.platform === 'win32' ? '\\' : '/'
  return c === a || c.startsWith(a.endsWith(sep) ? a : a + sep)
}

function list(value: string | undefined): string[] {
  if (!value) return []
  return value.split(';').map(s => s.trim()).filter(Boolean)
}

export function protectedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = list(env.AUTOVEVO_PROTECTED_STATE_ROOTS)
  return configured.length ? configured : DEFAULT_PROTECTED
}

export type GuardResult = { ok: boolean; reason?: string; stateDir: string }

/** 写入目标是否允许。 */
export function checkStateWrite(stateDir: string, env: NodeJS.ProcessEnv = process.env): GuardResult {
  const canonical = canonicalPath(stateDir)
  const allowed = list(env.AUTOVEVO_ALLOWED_STATE_ROOTS)
  if (allowed.length) {
    for (const root of allowed) {
      if (isInside(stateDir, root)) return { ok: true, stateDir: canonical }
    }
    return { ok: false, reason: 'outside_allowed_roots: 状态目录不在隔离白名单内', stateDir: canonical }
  }
  if (env.AUTOVEVO_ALLOW_STATE_WRITE === '1') return { ok: true, stateDir: canonical }
  if (isProductionWriteAuthorized()) return { ok: true, stateDir: canonical }
  for (const root of protectedRoots(env)) {
    if (isInside(stateDir, root)) {
      return { ok: false, reason: 'protected_state_root: 目标是受保护的生产状态库，需显式 AUTOVEVO_ALLOW_STATE_WRITE=1 或隔离白名单', stateDir: canonical }
    }
  }
  return { ok: true, stateDir: canonical }
}

/** 写入前调用；不通过直接抛错，绝不静默降级。 */
export function assertStateWriteAllowed(stateDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const result = checkStateWrite(stateDir, env)
  if (!result.ok) throw new Error('state_write_blocked: ' + result.reason + ' -> ' + result.stateDir)
}

/** 隔离脚本入口：显式声明隔离状态目录与白名单，返回应下发给父/子进程的 env。 */
export function isolatedStateEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    AUTOVEVO_STATE_DIR: join(root, 'state'),
    AUTOVEVO_ALLOWED_STATE_ROOTS: root,
    ...extra,
  }
}

/** 校验子进程应继承的 env：缺隔离声明直接报错。 */
export function assertChildEnv(env: NodeJS.ProcessEnv): void {
  if (!env.AUTOVEVO_STATE_DIR || !env.AUTOVEVO_ALLOWED_STATE_ROOTS) {
    throw new Error('state_write_blocked: 子进程 env 缺少 AUTOVEVO_STATE_DIR/AUTOVEVO_ALLOWED_STATE_ROOTS')
  }
  const result = checkStateWrite(env.AUTOVEVO_STATE_DIR, env)
  if (!result.ok) throw new Error('state_write_blocked: ' + result.reason)
}
