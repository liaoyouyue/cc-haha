// Real concurrency probe, no child-process startup skew: two acquisitions run
// concurrently inside one process. The lock must let exactly one of them win
// while the other is still inside its wait window, and the held intervals must
// never overlap.
import { REPO_ROOT } from './paths.ts'
import { acquireLock } from './lock.ts'

const results = []
for (let round = 1; round <= 5; round++) {
  const attempts = await Promise.all([
    acquireLock(REPO_ROOT, 'worker-a', 400).then(
      release => ({ who: 'a', got: true, release }),
      e => ({ who: 'a', got: false, error: e?.message }),
    ),
    acquireLock(REPO_ROOT, 'worker-b', 400).then(
      release => ({ who: 'b', got: true, release }),
      e => ({ who: 'b', got: false, error: e?.message }),
    ),
  ])
  const winner = attempts.find(a => a.got)
  const loser = attempts.find(a => !a.got)
  // hold the lock a while so a concurrent reader would see it locked
  if (winner?.release) {
    await new Promise(r => setTimeout(r, 200))
    winner.release()
  }
  results.push({
    round,
    winner: winner?.who ?? null,
    loser: loser?.who ?? null,
    loserReason: loser?.error ?? null,
    exclusive: Boolean(winner && loser),
  })
}
const allExclusive = results.every(r => r.exclusive)
console.log(JSON.stringify({ results, allExclusive, ok: allExclusive }, null, 2))
process.exit(allExclusive ? 0 : 1)
