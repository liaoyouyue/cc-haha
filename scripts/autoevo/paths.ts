import { join, resolve } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'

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

export function autoevoDir(_root?: string): string { return stateRoot() }
export function ledgerPath(_root?: string): string { return join(stateRoot(), 'ledger.json') }
export function lockPath(_root?: string): string { return join(stateRoot(), 'ledger.lock') }
export function experiencePath(_root?: string): string { return join(stateRoot(), 'experience.jsonl') }
export function approvalsPath(_root?: string): string { return join(stateRoot(), 'approvals') }
export function patchesPath(_root?: string): string { return join(stateRoot(), 'patches.json') }
export function runsPath(_root?: string): string { return join(stateRoot(), 'runs.jsonl') }
export function progressPath(_root?: string): string { return join(stateRoot(), 'progress.json') }

/** Per-scope lock file so unrelated tasks never block each other. */
export function scopedLockPath(_root: string | undefined, scope: string): string {
  const safe = scope.replace(/[^a-zA-Z0-9_.-]+/g, '-')
  return join(stateRoot(), 'locks', safe + '.lock')
}
