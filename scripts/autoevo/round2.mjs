import { runTask } from './engine.ts'
import { runSelfCheck } from './loops.ts'
import { loadLedger, recoverInterrupted, saveLedger, upsertTask, makeTask, markTask } from './ledger.ts'
import { searchByTopic } from './experience.ts'
import { registerCandidate, deployCandidate } from './lib/gate.ts'
import { recordHumanConfirmation } from './approval-gate.ts'

import { REPO_ROOT as root } from './paths.ts'
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'

async function main() {
  const results = []

  // 0. simulate a crashed prior process: inject a 'running' task, then recover
  const ledger0 = loadLedger(root)
  const crashed = markTask(
    makeTask({ id: 'crashed-sim', title: 'crashed-sim', fingerprint: 'fingerprint-crash-sim', maxAttempts: 3 }),
    'running',
    { workerId: 'dead-worker', attempts: 1 }
  )
  saveLedger(root, upsertTask(ledger0, crashed))
  const beforeRecover = loadLedger(root).tasks.find(t => t.id === 'crashed-sim')
  const recovered = recoverInterrupted(root)
  const afterRecover = recovered.tasks.find(t => t.id === 'crashed-sim')
  results.push([
    'restart-recovery',
    beforeRecover?.status === 'running' && afterRecover?.status === 'pending' ? 'ok' : 'FAIL',
    'before=' + beforeRecover?.status + ' after=' + afterRecover?.status,
  ])

  // 1. experience reuse: same topic as round1 self-check, so round1 lessons must be visible
  let priorCount = -1
  const priorTopics = searchByTopic(root, 'self-check', 5).length
  const rExp = await runTask({
    root,
    title: 'round2-with-lessons',
    topic: 'self-check',
    input: { phase: 'reuse' },
    maxAttempts: 1,
    checks: [(out) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async ({ priorExperiences }) => {
      priorCount = priorExperiences.length
      const res = await runSelfCheck(root)
      return { ok: res.ok, priorCount }
    },
  })
  results.push([
    'experience-reuse',
    rExp.status === 'completed' && priorCount > 0 ? 'ok' : 'FAIL',
    'priorLessons=' + priorCount + ' topicLessonsBefore=' + priorTopics,
  ])

  // 2. cross-round dedup: same title+input as round1 self-check must reuse the completed record
  const r1 = loadLedger(root).tasks.find(t => t.title === 'round1-self-check')
  const rDedup = await runTask({
    root,
    title: 'round1-self-check',
    topic: 'self-check',
    input: { phase: 'baseline' },
    maxAttempts: 1,
    checks: [(out) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async () => { throw new Error('dedup violated: run body executed') },
  })
  const dedupOk = rDedup.id === r1?.id && rDedup.status === 'completed'
  results.push(['cross-round-dedup', dedupOk ? 'ok' : 'FAIL', 'sameId=' + (rDedup.id === r1?.id) + ' status=' + rDedup.status])

  // 3. approval gate: deploy without approval must be denied
  const cand = registerCandidate({
    candidate_id: 'round2-candidate',
    sha256: 'c0ffee' + '0'.repeat(58),
    repo_version: repoVersion,
    deploy_relative_path: 'reports/round2.md',
    payload: '# round2 deploy artifact\n',
  })
  const denied = deployCandidate(cand)
  results.push(['approval-gate-denied', denied.ok === false ? 'ok' : 'FAIL', 'reason=' + denied.reason])

  // 4. approve then deploy succeeds
  recordHumanConfirmation({ candidate_id: cand.candidate_id, sha256: cand.sha256, repo_version: cand.repo_version, confirmed_at: new Date().toISOString(), confirmed_by: 'user', question: 'approve isolated deploy', answer: 'confirmed' })
  const deployed = deployCandidate(cand)
  results.push(['approval-gate-allowed', deployed.ok === true ? 'ok' : 'FAIL', 'target=' + (deployed.target ?? deployed.reason)])

  console.log(JSON.stringify({ round: 2, results }, null, 2))
  console.log(JSON.stringify({ ledger_tasks: loadLedger(root).tasks.length }, null, 2))
  process.exit(0)
}

main().catch((e) => {
  console.error('round2 failed:', e?.message ?? e)
  process.exit(1)
})
