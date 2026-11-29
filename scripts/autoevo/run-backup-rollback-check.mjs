// Isolated end-to-end check: backup -> deploy -> tamper -> rollback -> verify.
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { registerCandidate, deployCandidate, rollbackDeploy, deployRoot } from './lib/gate.ts'
import { recordHumanConfirmation } from './approval-gate.ts'

const root = join(process.env.TEMP, 'autoevo-backup-probe')
rmSync(root, { recursive: true, force: true })
process.env.AUTOVEVO_STATE_DIR = join(root, 'state')
process.env.AUTOVEVO_DEPLOY_ROOT = join(root, 'deploy')
process.env.AUTOVEVO_DEPLOY_ALLOWLIST = root
process.env.AUTOVEVO_APPROVAL_TOKEN = 'probe-token'
process.env.AUTOVEVO_DEPLOY_MODE = 'isolated-drill'
mkdirSync(process.env.AUTOVEVO_DEPLOY_ROOT, { recursive: true })

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex')
const results = []
const check = (name, cond, detail) => {
  results.push({ name, ok: !!cond, detail })
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''))
}

// Existing file that a deploy will overwrite.
const rel = 'reports/target.txt'
const original = 'ORIGINAL CONTENT v1\n'
mkdirSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, 'reports'), { recursive: true })
writeFileSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, rel), original, 'utf8')

const payload = 'NEW CONTENT v2\n'
const cand = registerCandidate({
  candidate_id: 'probe-overwrite',
  sha256: sha(payload),
  repo_version: 'probe-version',
  deploy_relative_path: rel,
  payload,
})
recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: cand.repo_version,
  target: rel,
  answer: 'yes',
  confirmed_by: 'probe-user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN,
  confirmed_at: new Date().toISOString(),
})

const deployed = deployCandidate(cand)
check('deploy overwrites existing file', deployed.ok && readFileSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, rel), 'utf8') === payload, JSON.stringify(deployed))
check('pre-deploy backup exists', !!deployed.backup && existsSync(deployed.backup), deployed.backup ?? 'none')
check('backup holds original bytes', !!deployed.backup && readFileSync(deployed.backup, 'utf8') === original)
check('backup is inside deploy root', !!deployed.backup && deployed.backup.startsWith(process.env.AUTOVEVO_DEPLOY_ROOT))

// Simulate tampering, then roll back to the original.
writeFileSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, rel), 'TAMPERED\n', 'utf8')
const rb = rollbackDeploy(rel, deployed.backup, sha(original))
check('rollback restores original', rb.ok && readFileSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, rel), 'utf8') === original, JSON.stringify(rb))

// Deploy to a path that did not exist: rollback must delete it.
const relNew = 'reports/created-by-deploy.txt'
const payload2 = 'CREATED\n'
const cand2 = registerCandidate({
  candidate_id: 'probe-create',
  sha256: sha(payload2),
  repo_version: 'probe-version',
  deploy_relative_path: relNew,
  payload: payload2,
})
recordHumanConfirmation({
  candidate_id: cand2.candidate_id,
  sha256: cand2.sha256,
  repo_version: cand2.repo_version,
  target: relNew,
  answer: 'yes',
  confirmed_by: 'probe-user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN,
  confirmed_at: new Date().toISOString(),
})
const deployed2 = deployCandidate(cand2)
check('deploy new file has no backup', deployed2.ok && !deployed2.backup, JSON.stringify(deployed2))
const rb2 = rollbackDeploy(relNew, undefined)
check('rollback deletes created file', rb2.ok && !existsSync(join(process.env.AUTOVEVO_DEPLOY_ROOT, relNew)), JSON.stringify(rb2))

// Rollback must refuse path escape.
const rb3 = rollbackDeploy('../escape.txt', deployed.backup)
check('rollback rejects path escape', !rb3.ok && rb3.reason === 'path_escape', JSON.stringify(rb3))

const failed = results.filter(r => !r.ok).length
console.log('SUMMARY pass=' + (results.length - failed) + ' fail=' + failed)
if (failed) process.exit(1)
