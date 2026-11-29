import { join, resolve } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'
import { assertStateWriteAllowed as assertStateDirWriteAllowed } from './state-guard.ts'

/** Repo root derived from this file's location (scripts/autoevo -> repo). */
export const REPO_ROOT = resolve(import.meta.dir, '..', '..')

/** Single state root: env override, else <repo>/.autoevo. */
export function stateRoot(): string {
  // Resolve to the long form: Windows short (8.3) paths point at the same
  // directory but compare unequal, which would break lock mutual exclusion
  // and make a confirmation written under one spelling invisible to a reader
  // using another. The directory is created first so realpath succeeds.
  const raw = process.env.AUTOVEVO_STATE_DIR ?? join(REPO_ROOT, '.autoevo')
  try {
    mkdirSync(raw, { recursive: true })
  } catch {
    // fall through to realpath below
  }
  try {
    return realpathSync.native(raw)
  } catch {
    try {
      return realpathSync(raw)
    } catch {
      return raw
    }
  }
}

/**
 * 状态写入守卫：任何状态写入前调用。
 * 生产库（默认 F:\autoevo-state）需要显式 AUTOVEVO_ALLOW_STATE_WRITE=1；
 * 隔离脚本用 AUTOVEVO_ALLOWED_STATE_ROOTS 限定沙箱根。
 */
export function assertStateWritable(env: NodeJS.ProcessEnv = process.env): void {
  assertStateDirWriteAllowed(stateRoot(), env)
}

// 注意：以下 *_path 的 root 参数只是逻辑标识，**不参与路径解析**。
// 状态根永远由 AUTOVEVO_STATE_DIR（或 stateRoot() 默认值）决定。
// 历史事故正是误以为传 root 就完成隔离；需要真正隔离请设置 env + 白名单。
export function autoevoDir(_logicalRoot?: string): string { return stateRoot() }
export function ledgerPath(_logicalRoot?: string): string { return join(stateRoot(), 'ledger.json') }
export function lockPath(_logicalRoot?: string): string { return join(stateRoot(), 'ledger.lock') }
export function experiencePath(_logicalRoot?: string): string { return join(stateRoot(), 'experience.jsonl') }
export function approvalsPath(_logicalRoot?: string): string { return join(stateRoot(), 'approvals') }
export function patchesPath(_logicalRoot?: string): string { return join(stateRoot(), 'patches.json') }
export function runsPath(_logicalRoot?: string): string { return join(stateRoot(), 'runs.jsonl') }
export function progressPath(_logicalRoot?: string): string { return join(stateRoot(), 'progress.json') }

/** Per-scope lock file so unrelated tasks never block each other. */
export function scopedLockPath(_logicalRoot: string | undefined, scope: string): string {
  const safe = scope.replace(/[^a-zA-Z0-9_.-]+/g, '-')
  return join(stateRoot(), 'locks', safe + '.lock')
}
