// Proves automatic deployment is disabled and legacy approval channels cannot
// unlock it. The fake token below is a negative-test input, not a credential.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { registerCandidate, deployCandidate, rollbackDeploy } from './lib/gate.ts'
import { recordHumanConfirmation } from './approval-gate.ts'

const root = join(process.env.TEMP, 'autoevo-lockout-probe')
rmSync(root, { recursive: true, force: true })
const state = join(root, 'state')
process.env.AUTOVEVO_STATE_DIR = state
process.env.AUTOVEVO_DEPLOY_ROOT = join(root, 'deploy')
process.env.AUTOVEVO_DEPLOY_ALLOWLIST = root
mkdirSync(process.env.AUTOVEVO_DEPLOY_ROOT, { recursive: true })

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex')
const results = []
const check = (name, cond, detail) => {
  results.push(!!cond)
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''))
}
const payload = 'LOCKOUT PAYLOAD\n'
const cand = registerCandidate({
  candidate_id: 'lockout-probe',
  sha256: sha(payload),
  repo_version: 'probe-version',
  deploy_relative_path: 'reports/lockout.txt',
  payload,
})

let dep = deployCandidate(cand)
check('deploy refused by default', !dep.ok && dep.reason === 'manual_deploy_only', JSON.stringify(dep))

// Legacy token + confirmation present: still refused.
process.env.AUTOVEVO_APPROVAL_TOKEN = 'legacy-negativetest-only'
const recorded = recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: cand.repo_version,
  target: cand.deploy_relative_path,
  answer: 'yes',
  confirmed_by: 'legacy-probe',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN,
  confirmed_at: new Date().toISOString(),
})
dep = deployCandidate(cand)
check('legacy approval cannot authorize deploy', !dep.ok && dep.reason === 'manual_deploy_only', 'approval=' + recorded.reason + ' deploy=' + dep.reason)

// Drill mode without an explicit isolated state dir: refused.
delete process.env.AUTOVEVO_STATE_DIR
process.env.AUTOVEVO_DEPLOY_MODE = 'isolated-drill'
dep = deployCandidate(cand)
check('drill requires isolated state dir', !dep.ok && dep.reason === 'manual_deploy_only', JSON.stringify(dep))

// Explicit drill: works, and rollback works.
process.env.AUTOVEVO_STATE_DIR = state
dep = deployCandidate(cand)
check('isolated drill deploy works', dep.ok === true, JSON.stringify(dep))
const rb = rollbackDeploy(cand.deploy_relative_path, dep.backup)
check('isolated drill rollback works', rb.ok === true, JSON.stringify(rb))
check('drill artifact removed after rollback', !existsSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, cand.deploy_relative_path)))

const failed = results.filter(r => !r).length
console.log('SUMMARY pass=' + (results.length - failed) + ' fail=' + failed)
if (failed) process.exit(1)
