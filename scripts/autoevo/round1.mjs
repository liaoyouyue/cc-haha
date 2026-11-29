import { runTask } from './engine.ts'
import { runSelfCheck, runUpstreamWatch } from './loops.ts'
import { loadLedger } from './ledger.ts'
import { recordHumanConfirmation } from './approval-gate.ts'
import { searchExperiences } from './experience.ts'
import { join } from 'node:path'

import { REPO_ROOT as root } from './paths.ts'
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'

async function main() {
  const runs = []
  // Round 1: self_check baseline, forced-fail once then succeed, then self_check again
  const r1 = await runTask({
    root,
    title: 'round1-self-check',
    topic: 'self-check',
    input: { phase: 'baseline' },
    maxAttempts: 2,
    checks: [(out) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async ({ attempt }) => {
      if (attempt === 1) return { ok: false, note: 'simulated first-attempt failure' }
      const res = await runSelfCheck(root)
      return { ok: res.ok, runId: res.runId, steps: res.steps }
    },
  })
  runs.push(['round1-self-check', r1.status, r1.attempts, r1.lastError])

  const r2 = await runTask({
    root,
    title: 'round1-upstream-watch',
    topic: 'upstream-watch',
    input: { phase: 'baseline' },
    maxAttempts: 1,
    checks: [(out) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async () => {
      const res = await runUpstreamWatch(root, join(root, 'package.json'))
      return { ok: res.ok, runId: res.runId, steps: res.steps }
    },
  })
  runs.push(['round1-upstream-watch', r2.status, r2.attempts, r2.lastError])

  const r3 = await runTask({
    root,
    title: 'round1-self-check',
    topic: 'self-check',
    input: { phase: 'baseline' },
    maxAttempts: 2,
    checks: [(out) => ({ ok: out?.ok === true, reason: 'ok!=true' })],
    run: async () => {
      const res = await runSelfCheck(root)
      return { ok: res.ok, runId: res.runId, steps: res.steps }
    },
  })
  runs.push(['round1-self-check(dedup)', r3.status, r3.attempts, r3.id === r1.id ? 'dedup-same-id' : 'new-id'])

  console.log(JSON.stringify({ round: 1, runs }, null, 2))
  const ledger = loadLedger(root)
  const lessons = searchExperiences(root, 'round1', 10)
  console.log(JSON.stringify({ ledger_tasks: ledger.tasks.length, lessons: lessons.length }, null, 2))
  process.exit(0)
}

main().catch((e) => {
  console.error('round1 failed:', e?.message ?? e)
  process.exit(1)
})
