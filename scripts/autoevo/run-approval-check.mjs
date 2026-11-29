// Verifies the human-confirmation gate:
//  - no confirmation            -> deploy denied
//  - agent-authored record     -> rejected, still denied
//  - wrong hash                -> hash_mismatch
//  - wrong target version      -> version_mismatch
//  - valid human confirmation  -> deploy allowed (isolated deploy root)
import { recordHumanConfirmation, evaluateApproval, proposalFor } from './approval-gate.ts'
import { registerCandidate, deployCandidate } from './lib/gate.ts'

const results = []
const payload = '# candidate payload\n'
const sha = await import('node:crypto').then(m => m.createHash('sha256').update(payload).digest('hex'))
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'

const cand = registerCandidate({
  candidate_id: 'approval-check-candidate',
  sha256: sha,
  repo_version: repoVersion,
  deploy_relative_path: 'reports/approval-check.md',
  payload,
})

// 1. no confirmation at all
let r = deployCandidate(cand)
results.push(['no-confirmation-denied', r.ok === false && r.reason === 'confirmation_missing' ? 'ok' : 'FAIL', r.reason])

// 2. an agent-authored confirmation must be refused
const selfTry = recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: cand.repo_version,
  confirmed_at: new Date().toISOString(),
  confirmed_by: 'agent',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN ?? '',
  question: proposalFor({ candidate_id: cand.candidate_id, sha256: cand.sha256, repo_version: cand.repo_version, title: 't', target: 'x' }),
  answer: 'yes',
})
results.push(['agent-cannot-approve', selfTry.ok === false ? 'ok' : 'FAIL', selfTry.reason])

// 3. a human confirmation for a different hash
recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: '0'.repeat(64),
  repo_version: cand.repo_version,
  confirmed_at: new Date().toISOString(),
  confirmed_by: 'user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN ?? '',
  question: 'q',
  answer: 'yes',
})
r = deployCandidate(cand)
results.push(['hash-mismatch-denied', r.ok === false && r.reason === 'hash_mismatch' ? 'ok' : 'FAIL', r.reason])

// 4. a human confirmation for a different target version
recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: 'some-other-version',
  confirmed_at: new Date().toISOString(),
  confirmed_by: 'user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN ?? '',
  question: 'q',
  answer: 'yes',
})
r = deployCandidate(cand)
results.push(['version-mismatch-denied', r.ok === false && r.reason === 'version_mismatch' ? 'ok' : 'FAIL', r.reason])

// 5. a real human confirmation bound to this hash and version
recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: cand.repo_version,
  confirmed_at: new Date().toISOString(),
  confirmed_by: 'user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN ?? '',
  question: proposalFor({ candidate_id: cand.candidate_id, sha256: cand.sha256, repo_version: cand.repo_version, title: 'deploy candidate', target: cand.deploy_relative_path }),
  answer: '确认',
})
r = deployCandidate(cand)
const deployRoot = process.env.AUTOVEVO_DEPLOY_ROOT ?? ''
const norm = (s) => s.toLowerCase().split(String.fromCharCode(92)).join('/')
results.push(['human-confirmed-deploy', r.ok === true && norm(String(r.target ?? '')).startsWith(norm(deployRoot)) ? 'ok' : 'FAIL',
  'reason=' + r.reason + ' insideIsolated=' + norm(String(r.target ?? '')).startsWith(norm(deployRoot))])

console.log(JSON.stringify({ results, sha, repoVersion, deployRoot }, null, 2))
process.exit(results.every(x => x[1] === 'ok') ? 0 : 1)
