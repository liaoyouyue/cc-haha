// Second real round. Round 1 already ran the scheduled tasks, so this round
// exercises the follow-up path: a new scheduled occurrence that must reuse
// round 1's experience, plus recovery, concurrency, dedup and the approval gate.
import { spawnSync } from 'node:child_process'
import { assertIsolatedConfigDir } from './config-guard.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { dispatch } from './scheduler.ts'
import { loadLedger, saveLedger, upsertTask, makeTask, markTask, recoverInterrupted } from './ledger.ts'
import { searchByTopic, listExperiences } from './experience.ts'
import { registerCandidate, deployCandidate } from './lib/gate.ts'
import { upstreamDiff, issueRouterHealth } from './sources.ts'

const configDir = process.env.AUTOVEVO_CONFIG_DIR
if (!configDir) {
  console.error('AUTOVEVO_CONFIG_DIR is required')
  process.exit(2)
}
assertIsolatedConfigDir(configDir)
const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'
const results = []

// The scheduler file gets a follow-up occurrence: same names but a new
// schedule, so the dispatcher treats it as new work while the topic keeps
// the experience link.
const taskFile = join(configDir, 'scheduled_tasks.json')
const body = JSON.parse(await Bun.file(taskFile).text())
const now = new Date()
body.tasks = [
  {
    id: 'autoevo-health-r2',
    name: 'cchh-self-check',
    cron: '*/2 * * * *',
    prompt: 'autoevo self check follow-up',
    createdAt: now.getTime(),
    recurring: true,
  },
  {
    id: 'autoevo-upstream-r2',
    name: 'cchh-upstream-watch',
    cron: '*/2 * * * *',
    prompt: 'autoevo upstream watch follow-up',
    createdAt: now.getTime(),
    recurring: true,
  },
]
await Bun.write(taskFile, JSON.stringify(body, null, 2))

// 1. interrupted-task recovery on the real ledger
const baseLedger = loadLedger(REPO_ROOT)
const crashed = markTask(
  makeTask({ id: 'real-crashed-sim', title: 'real-crashed-sim', fingerprint: 'fp-real-crash', maxAttempts: 3 }),
  'running',
  { workerId: 'dead-worker', attempts: 1 }
)
saveLedger(REPO_ROOT, upsertTask(baseLedger, crashed))
const injected = loadLedger(REPO_ROOT).tasks.find(t => t.id === 'real-crashed-sim')
const recovered = recoverInterrupted(REPO_ROOT)
const after = recovered.tasks.find(t => t.id === 'real-crashed-sim')
results.push(['interrupted-recovery', injected?.status === 'running' && after?.status === 'pending' ? 'ok' : 'FAIL', (injected?.status ?? '?') + '->' + (after?.status ?? '?')])

// 2. round 2 dispatch must fire and must reuse round 1 experience
const priorBefore = searchByTopic(REPO_ROOT, 'self-check', 10).length
const report = await dispatch({ repoRoot: REPO_ROOT, configDir, upstreamRef })
const reused = report.fired.some(f => f.priorLessons > 0)
results.push(['round2-fires-with-experience', report.fired.length > 0 && reused ? 'ok' : 'FAIL',
  'fired=' + report.fired.map(f => f.name + ':' + f.status + ':prior=' + f.priorLessons).join(',') + ' priorBefore=' + priorBefore])

// 3. dispatching the same occurrence again must dedup
const report2 = await dispatch({ repoRoot: REPO_ROOT, configDir, upstreamRef })
results.push(['cross-round-dedup', report2.fired.length === 0 && report2.skipped.length > 0 ? 'ok' : 'FAIL',
  'skipped=' + report2.skipped.map(s => s.reason).join('|')])

// 4. concurrency: real parallel lock contention must stay exclusive
const concurrent = spawnSync(process.execPath, ['--no-env-file', join(REPO_ROOT, 'scripts', 'autoevo', 'concurrent-probe.mjs')], {
  cwd: REPO_ROOT,
  env: { ...process.env },
  encoding: 'utf8',
  timeout: 300000,
})
let concurrentOk = false
let concurrentDetail = 'exit=' + concurrent.status
try {
  const parsed = JSON.parse((concurrent.stdout ?? '').trim())
  concurrentOk = parsed.ok === true
  concurrentDetail = 'rounds=' + (parsed.results ?? []).length + ' allExclusive=' + parsed.allExclusive
} catch {
  concurrentDetail = 'unparsable: ' + (concurrent.stdout ?? '').trim().slice(0, 120)
}
results.push(['concurrent-lock', concurrentOk ? 'ok' : 'FAIL', concurrentDetail])

// 5. approval gate on a real upstream candidate
const upstream = upstreamDiff(REPO_ROOT, upstreamRef)
const candidatePayload = JSON.stringify({
  upstreamSha: upstream.data.upstreamSha,
  changedFiles: (upstream.data.changedFiles ?? []).length,
  recentCommits: (upstream.data.recentCommits ?? []).slice(0, 3),
})
const sha = await import('node:crypto').then(m => m.createHash('sha256').update(candidatePayload).digest('hex'))
const cand = registerCandidate({
  candidate_id: 'real-upstream-candidate',
  sha256: sha,
  repo_version: repoVersion,
  deploy_relative_path: 'reports/real-upstream-candidate.json',
  payload: candidatePayload,
})
const denied = deployCandidate(cand)
results.push(['approval-denied', denied.ok === false ? 'ok' : 'FAIL', 'reason=' + denied.reason])
recordHumanConfirmation({ candidate_id: cand.candidate_id, sha256: cand.sha256, repo_version: cand.repo_version, confirmed_at: new Date().toISOString(), confirmed_by: 'user', question: 'approve isolated deploy', answer: 'confirmed' })
const deployed = deployCandidate(cand)
const deployRoot = process.env.AUTOVEVO_DEPLOY_ROOT ?? ''
const norm = (s) => s.toLowerCase().split(String.fromCharCode(92)).join('/')
const inside = norm(String(deployed.target ?? '')).startsWith(norm(deployRoot))
results.push(['approval-allowed', deployed.ok === true && inside ? 'ok' : 'FAIL',
  'target=' + (deployed.target ?? deployed.reason) + ' insideIsolated=' + inside])

const usage = process.memoryUsage()
console.log(JSON.stringify({
  results,
  experiences: listExperiences(REPO_ROOT).length,
  ledgerTasks: loadLedger(REPO_ROOT).tasks.length,
  healthDetail: report.health?.detail ?? null,
  upstreamDetail: report.upstream?.detail ?? null,
  memoryRssMb: Math.round(usage.rss / 1048576),
  deployRoot,
}, null, 2))
process.exit(0)
