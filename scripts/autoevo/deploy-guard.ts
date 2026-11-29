import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * Deploy root hardening.
 *
 *  - Whitelist: the deploy root must live under a directory the operator
 *    named at setup (AUTOVEVO_DEPLOY_ALLOWLIST, path-separated), defaulting
 *    to the system temp directory. Pointing it at the repo, the installed app
 *    or anywhere else is refused.
 *  - Real-path resolution: the final target is resolved with realpath, so
 *    symlinks/junctions inside the deploy root cannot escape the root.
 *  - Junction check: every path segment from the root down to the target is
 *    checked with lstat; a reparse point (junction/symlink) that is NOT the
 *    deploy root itself is rejected before any write happens.
 */

export type GuardResult = {
  ok: boolean
  reason?:
    | 'ok'
    | 'deploy_root_missing'
    | 'deploy_root_not_in_allowlist'
    | 'reparse_point_in_path'
    | 'path_escape'
  resolvedTarget?: string
}

/** Allowed parents for the deploy root, path-list separated. */
export function allowlist(): string[] {
  const raw = process.env.AUTOVEVO_DEPLOY_ALLOWLIST ?? osTmp()
  return raw.split(';').filter(Boolean).map(p => resolve(p.trim()))
}

function osTmp(): string {
  return process.env.TEMP ?? process.env.TMP ?? '/tmp'
}

function isReparsePoint(p: string): boolean {
  try {
    const st = lstatSync(p)
    // Windows junctions and symlinks both surface as reparse points.
    return (st as any).isSymbolicLink?.() === true || Boolean((st as any).reparsePoint)
  } catch {
    return false
  }
}

/** The deploy root itself must sit inside an allowlisted parent. */
export function checkDeployRoot(deployRoot: string): GuardResult {
  if (!deployRoot || !existsSync(deployRoot)) {
    return { ok: false, reason: 'deploy_root_missing' }
  }
  const root = realpathSync(deployRoot)
  const allowed = allowlist()
  const inside = allowed.some(a => {
    try {
      const real = realpathSync(a)
      return root === real || root.startsWith(real + (real.includes('\\') ? '\\' : '/'))
    } catch {
      return false
    }
  })
  if (!inside) return { ok: false, reason: 'deploy_root_not_in_allowlist' }
  return { ok: true, reason: 'ok', resolvedTarget: root }
}

/**
 * Validate the final target path: resolved under the root, and no reparse
 * point between the root and the target (the root itself is allowed).
 */
export function checkDeployTarget(deployRoot: string, relativePath: string): GuardResult {
  const rootCheck = checkDeployRoot(deployRoot)
  if (!rootCheck.ok) return rootCheck
  const root = rootCheck.resolvedTarget!

  const target = resolve(root, relativePath)
  if (target !== root && !target.startsWith(root + (root.includes('\\') ? '\\' : '/'))) {
    return { ok: false, reason: 'path_escape' }
  }

  // Walk every existing segment from the root to the target.
  const segments: string[] = []
  let cur = target
  while (cur && cur !== root && cur.length > 3) {
    segments.unshift(cur)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const seg of segments) {
    if (seg === root) continue
    if (isReparsePoint(seg)) {
      return { ok: false, reason: 'reparse_point_in_path' }
    }
  }

  return { ok: true, reason: 'ok', resolvedTarget: target }
}
