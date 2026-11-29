import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { stateDir, atomicWrite } from './state.ts'
import { assertStateWritable, stateRoot } from '../paths.ts'
import { ensureDir } from '../fs.ts'
import { evaluateApproval } from '../approval-gate.ts'
import { checkDeployTarget } from '../deploy-guard.ts'

/** Resolved at call time so each run can point at its own deploy root. */
export function deployRoot(): string {
  return process.env.AUTOVEVO_DEPLOY_ROOT ?? join(stateRoot(), 'deploy')
}

export interface Candidate {
  candidate_id: string
  sha256: string
  repo_version: string
  deploy_relative_path: string
  payload: string
  created_at: string
}

export function candidatesDir(): string {
  return join(stateDir(), 'candidates')
}

export function approvalsDir(): string {
  return join(stateDir(), 'approvals')
}

export function registerCandidate(
  cand: Omit<Candidate, 'created_at'>,
  opts: { replace?: boolean } = {},
): Candidate {
  assertStateWritable()
  ensureDir(candidatesDir())
  const p = join(candidatesDir(), `${cand.sha256}.json`)
  if (existsSync(p) && !opts.replace) {
    return JSON.parse(readFileSync(p, 'utf8')) as Candidate
  }
  const rec: Candidate = { ...cand, created_at: new Date().toISOString() }
  atomicWrite(p, JSON.stringify(rec, null, 2))
  return rec
}

export function loadCandidate(sha256: string): Candidate | null {
  const p = join(candidatesDir(), `${sha256}.json`)
  if (!existsSync(p)) return null
  return JSON.parse(readFileSync(p, 'utf8')) as Candidate
}

export interface DeployResult {
  ok: boolean
  reason: string
  target?: string
  /** Pre-deploy copy of the target file, when one existed. */
  backup?: string
}

/**
 * Automatic deployment is disabled in the product. Old token / self-signed /
 * DPAPI approvals are not deployment authorization. Only an explicit isolated
 * drill (state dir + allowlisted deploy root) may exercise this path.
 */
function drillModeAllowed(): boolean {
  return process.env.AUTOVEVO_DEPLOY_MODE === 'isolated-drill' && !!process.env.AUTOVEVO_STATE_DIR
}

export function deployCandidate(cand: Candidate): DeployResult {
  if (!drillModeAllowed()) return { ok: false, reason: 'manual_deploy_only' }
  // Kept for drill bookkeeping only; never treated as production authorization.
  const gate = evaluateApproval({
    candidate_id: cand.candidate_id,
    sha256: cand.sha256,
    repo_version: cand.repo_version,
    title: 'deploy ' + cand.deploy_relative_path,
    target: cand.deploy_relative_path,
  })
  if (!gate.ok) return { ok: false, reason: gate.reason }
  // Deploy-root allowlist + realpath/junction escape check.
  const guarded = checkDeployTarget(deployRoot(), cand.deploy_relative_path)
  if (!guarded.ok) return { ok: false, reason: guarded.reason! }
  const target = resolve(deployRoot(), cand.deploy_relative_path)
  // Re-verify the payload hash at deploy time.
  const actual = createHash('sha256').update(cand.payload, 'utf8').digest('hex')
  if (actual !== cand.sha256) return { ok: false, reason: 'payload_hash_mismatch' }
  // The target must stay inside the deploy root.
  const rootReal = resolve(deployRoot())
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    return { ok: false, reason: 'path_escape' }
  }
  mkdirSync(dirname(target), { recursive: true })
  // Back up an existing target before overwriting, under the deploy root so
  // rollback never reaches outside it.
  let backup: string | undefined
  if (existsSync(target)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backup = join(deployRoot(), '.rollback', stamp, cand.sha256, cand.deploy_relative_path)
    mkdirSync(dirname(backup), { recursive: true })
    copyFileSync(target, backup)
  }
  writeFileSync(target, cand.payload, 'utf8')
  // Read back and re-verify what actually landed on disk.
  const landed = createHash('sha256').update(readFileSync(target, 'utf8'), 'utf8').digest('hex')
  if (landed !== cand.sha256) return { ok: false, reason: 'readback_hash_mismatch', target, backup }
  return { ok: true, reason: 'deployed', target, backup }
}

/**
 * Undo a deploy: restore the pre-deploy backup, or delete the file when the
 * deploy created it. Verifies the restored content hash before reporting ok.
 */
export function rollbackDeploy(
  deployRelativePath: string,
  backup?: string,
  expectedRestoredSha256?: string,
): { ok: boolean; reason: string; target: string } {
  if (!drillModeAllowed()) return { ok: false, reason: 'manual_deploy_only', target: '' }
  const guarded = checkDeployTarget(deployRoot(), deployRelativePath)
  if (!guarded.ok) return { ok: false, reason: guarded.reason!, target: '' }
  const target = resolve(deployRoot(), deployRelativePath)
  if (backup) {
    if (!existsSync(backup)) return { ok: false, reason: 'backup_missing', target }
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(backup, target)
  } else {
    if (existsSync(target)) unlinkSync(target)
    return { ok: true, reason: 'removed', target }
  }
  if (expectedRestoredSha256) {
    const restored = createHash('sha256').update(readFileSync(target, 'utf8'), 'utf8').digest('hex')
    if (restored !== expectedRestoredSha256) return { ok: false, reason: 'restore_hash_mismatch', target }
  }
  return { ok: true, reason: 'rolled_back', target }
}