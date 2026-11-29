import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadCandidate } from './lib/gate'
import { loadLedger } from './ledger'
import { listExperiences } from './experience'
import { loadConfirmations } from './approval-gate'
import { REPO_ROOT } from './paths'

/**
 * Read-only status view. Approval is deliberately NOT available here: the
 * only way to approve is a human confirmation record written by
 * approval-gate.ts, which binds the candidate hash and target version.
 */
const cmd = process.argv[2]

function fail(msg: string): never {
  console.error(msg)
  process.exit(2)
}

if (cmd === 'status') {
  const ledger = loadLedger(REPO_ROOT)
  const lessons = listExperiences()
  console.log(
    JSON.stringify(
      {
        ledger: Object.fromEntries(
          ledger.tasks.map(task => [
            task.id,
            { title: task.title, status: task.status, attempts: task.attempts, max: task.maxAttempts },
          ])
        ),
        lessons_count: lessons.length,
        lesson_topics: lessons.map(l => l.topic ?? l.taskTitle),
        confirmations: loadConfirmations().map(c => ({
          candidate_id: c.candidate_id,
          sha256: c.sha256.slice(0, 12),
          repo_version: c.repo_version.slice(0, 12),
          confirmed_by: c.confirmed_by,
        })),
      },
      null,
      2
    )
  )
} else if (cmd === 'candidate') {
  const sha = process.argv[3]
  if (!sha) fail('usage: cli.ts candidate <sha256>')
  const cand = loadCandidate(sha)
  if (!cand) fail('candidate not found: ' + sha)
  console.log(JSON.stringify(cand, null, 2))
} else {
  fail('usage: cli.ts status|candidate')
}
