// Sustained-run resource check: several cron-triggered rounds in one process,
// measuring RSS growth, ledger growth and per-round duration.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { assertIsolatedConfigDir } from './config-guard.ts'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { startCronBridge } from './cron-bridge.ts'
import { runTask } from './engine.ts'
import { loadLedger } from './ledger.ts'
import { issueRouterHealth, upstreamDiff } from './sources.ts'

const configDir = process.env.AUTOVEVO_CONFIG_DIR
if (!configDir) { console.error('AUTOVEVO_CONFIG_DIR is required'); process.exit(2) }
assertIsolatedConfigDir(configDir)
const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
mkdirSync(join(configDir, '.claude'), { recursive: true })

const ROUNDS = Number(process.env.AUTOVEVO_SOAK_ROUNDS ?? '4')
const samples = []
let fired = 0
const writeTasks = (n) => {
  const now = new Date()
  writeFileSync(join(configDir, '.claude', 'scheduled_tasks.json'), JSON.stringify({
    tasks: [
      { id: 'soak-health-' + n, name: 'cchh-self-check', cron: '* * * * *', prompt: 'soak health', createdAt: now.getTime(), recurring: true },
      { id: 'soak-upstream-' + n, name: 'cchh-upstream-watch', cron: '* * * * *', prompt: 'soak upstream', createdAt: now.getTime(), recurring: true },
    ],
    creations: {},
    schemaVersion: 1,
  }), 'utf8')
}
writeTasks(0)

const bridge = startCronBridge({
  configDir,
  lockIdentity: 'autoevo-soak',
  onFireTask: async (task) => {
    const source = task.name === 'cchh-self-check' ? 'health' : 'upstream'
    const t0 = Date.now()
    const rec = await runTask({
      root: REPO_ROOT,
      title: task.name,
      topic: source === 'health' ? 'self-check' : 'upstream-watch',
      input: { source, cron: task.cron, upstreamRef, soakRound: fired },
      maxAttempts: 2,
      checks: [(out) => ({ ok: out?.ok === true && out?.data != null, reason: 'source failed' })],
      run: async () => (source === 'health' ? issueRouterHealth(REPO_ROOT) : upstreamDiff(REPO_ROOT, upstreamRef)),
    })
    fired++
    const mem = process.memoryUsage()
    samples.push({
      fired,
      name: task.name,
      status: rec.status,
      attempts: rec.attempts,
      durationMs: Date.now() - t0,
      rssMb: Math.round(mem.rss / 1048576),
      heapMb: Math.round(mem.heapUsed / 1048576),
      ledgerTasks: loadLedger(REPO_ROOT).tasks.length,
    })
  },
})

// Let the real scheduler drive the rounds.
const deadline = Date.now() + (ROUNDS * 70_000 + 30_000)
while (fired < ROUNDS * 2 && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 500))
}
bridge.stop()

const rss = samples.map(s => s.rssMb)
const dur = samples.map(s => s.durationMs)
console.log(JSON.stringify({
  samples,
  rssFirst: rss[0] ?? null,
  rssLast: rss[rss.length - 1] ?? null,
  rssGrowthMb: rss.length ? rss[rss.length - 1] - rss[0] : null,
  durationMinMs: dur.length ? Math.min(...dur) : null,
  durationMaxMs: dur.length ? Math.max(...dur) : null,
  ledgerTasks: loadLedger(REPO_ROOT).tasks.length,
}, null, 2))
process.exit(samples.length >= ROUNDS * 2 ? 0 : 1)
