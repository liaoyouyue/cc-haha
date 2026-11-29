// Final acceptance: two unattended rounds driven by the repo's real scheduler.
// The self-check source reads an isolated Issue Router database (built with
// the real CLI) so the health verdict reflects a live router, not an
// uninitialized one.
import { spawnSync } from 'node:child_process'
import { assertIsolatedConfigDir } from './config-guard.ts'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { startCronBridge } from './cron-bridge.ts'
import { runTask } from './engine.ts'
import { loadLedger, saveLedger, upsertTask, makeTask, markTask, recoverInterrupted } from './ledger.ts'
import { searchByTopic, listExperiences } from './experience.ts'
import { issueRouterHealth, upstreamDiff } from './sources.ts'
import { evaluateApproval, recordHumanConfirmation, proposalFor } from './approval-gate.ts'
import { registerCandidate, deployCandidate } from './lib/gate.ts'
import { makeFixtureRepo, routerCall } from './router-fixture.mjs'

const configDir = process.env.AUTOVEVO_CONFIG_DIR
if (!configDir) { console.error('AUTOVEVO_CONFIG_DIR is required'); process.exit(2) }
// Automatic deployment is disabled: no approval token is generated here.
assertIsolatedConfigDir(configDir)
const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'
const results = []
const firedRounds = []

// Isolated router with a real database and one real issue.
const router = makeFixtureRepo()
routerCall(router, 'install-exclude')
routerCall(router, 'init', { repository_id: '12345', repository: 'local/autoevo', required_checks: ['pr-quality-gate'] })
routerCall(router, 'configure', { created_since: '2026-10-23T04:01:01.000Z', reference: 'fixture://policy' })
routerCall(router, 'observe', {
  scan_id: 'accept-scan',
  cursor_before: '',
  cursor_after: 'accept-scan',
  complete: true,
  baseline: true,
  candidates: [{ number: 7, title: 'isolated router issue', state: 'open', fingerprint: 'fp-7', updated_at: '2026-10-28T03:00:00.000Z', created_at: '2026-10-24T03:00:00.000Z' }],
})
process.env.AUTOVEVO_ROUTER_CWD = router.primary

mkdirSync(join(configDir, '.claude'), { recursive: true })
const now = new Date()
writeFileSync(join(configDir, '.claude', 'scheduled_tasks.json'), JSON.stringify({
  tasks: [
    { id: 'accept-health-r1', name: 'cchh-self-check', cron: '* * * * *', prompt: 'self check', createdAt: now.getTime(), recurring: true },
    { id: 'accept-upstream-r1', name: 'cchh-upstream-watch', cron: '* * * * *', prompt: 'upstream watch', createdAt: now.getTime(), recurring: true },
  ],
  creations: {},
  schemaVersion: 1,
}), 'utf8')

const runSource = async (source) => {
  if (source === 'health') return issueRouterHealth(REPO_ROOT)
  return upstreamDiff(REPO_ROOT, upstreamRef)
}

const startRound = (round, cron) => {
  writeFileSync(join(configDir, '.claude', 'scheduled_tasks.json'), JSON.stringify({
    tasks: [
      { id: 'accept-health-r' + round, name: 'cchh-self-check', cron, prompt: 'self check r' + round, createdAt: Date.now(), recurring: true },
      { id: 'accept-upstream-r' + round, name: 'cchh-upstream-watch', cron, prompt: 'upstream watch r' + round, createdAt: Date.now(), recurring: true },
    ],
    creations: {},
    schemaVersion: 1,
  }), 'utf8')
  return startCronBridge({
    configDir,
    lockIdentity: 'autoevo-accept',
    onFireTask: async (task) => {
      const source = task.name === 'cchh-self-check' ? 'health' : 'upstream'
      const rec = await runTask({
        root: REPO_ROOT,
        title: task.name,
        topic: source === 'health' ? 'self-check' : 'upstream-watch',
        input: { source, cron: task.cron, upstreamRef, round },
        maxAttempts: 2,
        checks: [(out) => ({ ok: out?.ok === true && out?.data != null, reason: 'source failed' })],
        run: async () => runSource(source),
      })
      firedRounds.push({ round, name: task.name, status: rec.status, attempts: rec.attempts })
    },
  })
}

const bridge = startRound(1, '* * * * *')
const deadline = Date.now() + 90_000
while (firedRounds.filter(f => f.round === 1).length < 2 && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 400))
}
bridge.stop()
results.push(['round1-cron-auto-trigger', firedRounds.filter(f => f.round === 1).length >= 2 ? 'ok' : 'FAIL',
  'fired=' + firedRounds.filter(f => f.round === 1).map(f => f.name + ':' + f.status).join(',')])

const bridge2 = startRound(2, '*/2 * * * *')
const deadline2 = Date.now() + 150_000
while (firedRounds.filter(f => f.round === 2).length < 2 && Date.now() < deadline2) {
  await new Promise(r => setTimeout(r, 400))
}
bridge2.stop()
results.push(['round2-cron-auto-trigger', firedRounds.filter(f => f.round === 2).length >= 2 ? 'ok' : 'FAIL',
  'fired=' + firedRounds.filter(f => f.round === 2).map(f => f.name + ':' + f.status).join(',')])

// both rounds must have completed (not merely fired)
const allCompleted = firedRounds.length >= 4 && firedRounds.every(f => f.status === 'completed')
results.push(['all-rounds-completed', allCompleted ? 'ok' : 'FAIL',
  firedRounds.map(f => f.round + ':' + f.name + ':' + f.status).join(',')])

const lessons = searchByTopic(REPO_ROOT, 'self-check', 10)
results.push(['experience-reused', lessons.length > 0 ? 'ok' : 'FAIL', 'selfCheckLessons=' + lessons.length])

const base = loadLedger(REPO_ROOT)
const crashed = markTask(makeTask({ id: 'accept-crashed', title: 'accept-crashed', fingerprint: 'fp-accept-crash', maxAttempts: 3 }), 'running', { workerId: 'dead', attempts: 1 })
saveLedger(REPO_ROOT, upsertTask(base, crashed))
const injected = loadLedger(REPO_ROOT).tasks.find(t => t.id === 'accept-crashed')
const recovered = recoverInterrupted(REPO_ROOT)
const after = recovered.tasks.find(t => t.id === 'accept-crashed')
results.push(['interrupted-recovery', injected?.status === 'running' && after?.status === 'pending' ? 'ok' : 'FAIL', (injected?.status ?? '?') + '->' + (after?.status ?? '?')])

const concurrent = spawnSync(process.execPath, ['--no-env-file', join(REPO_ROOT, 'scripts', 'autoevo', 'concurrent-probe.mjs')], { cwd: REPO_ROOT, env: { ...process.env }, encoding: 'utf8', timeout: 120000 })
let lockOk = false
let lockDetail = 'exit=' + concurrent.status
try {
  const parsed = JSON.parse((concurrent.stdout ?? '').trim())
  lockOk = parsed.ok === true
  lockDetail = 'rounds=' + (parsed.results ?? []).length + ' allExclusive=' + parsed.allExclusive
} catch { lockDetail = 'unparsable' }
results.push(['cross-process-lock', lockOk ? 'ok' : 'FAIL', lockDetail])

const upstream = upstreamDiff(REPO_ROOT, upstreamRef)
const payload = JSON.stringify({ upstreamSha: upstream.data.upstreamSha, changedFiles: (upstream.data.changedFiles ?? []).length })
const sha = await import('node:crypto').then(m => m.createHash('sha256').update(payload).digest('hex'))
const cand = registerCandidate({ candidate_id: 'accept-upstream-candidate', sha256: sha, repo_version: repoVersion, deploy_relative_path: 'reports/accept-upstream.json', payload })
let dep = deployCandidate(cand)
results.push(['deploy-denied-manual-only', dep.ok === false && dep.reason === 'manual_deploy_only' ? 'ok' : 'FAIL', dep.reason])
// Legacy approval channels must not unlock deployment either.
const legacy = recordHumanConfirmation({
  candidate_id: cand.candidate_id,
  sha256: cand.sha256,
  repo_version: cand.repo_version,
  confirmed_at: new Date().toISOString(),
  confirmed_by: 'user',
  token: process.env.AUTOVEVO_APPROVAL_TOKEN ?? '',
  question: proposalFor({ candidate_id: cand.candidate_id, sha256: cand.sha256, repo_version: cand.repo_version, title: 'apply upstream candidate', target: cand.deploy_relative_path }),
  answer: '确认',
})
dep = deployCandidate(cand)
results.push(['legacy-approval-cannot-deploy', dep.reason === 'manual_deploy_only' ? 'ok' : 'FAIL', 'approval=' + legacy.reason + ' deploy=' + dep.reason])

const usage = process.memoryUsage()
console.log(JSON.stringify({
  results,
  rounds: firedRounds,
  experiences: listExperiences(REPO_ROOT).length,
  ledgerTasks: loadLedger(REPO_ROOT).tasks.length,
  memoryRssMb: Math.round(usage.rss / 1048576),
  upstreamDetail: upstream.detail,
  routerRepo: router.primary,
}, null, 2))
process.exit(results.every(r => r[1] === 'ok') ? 0 : 1)
