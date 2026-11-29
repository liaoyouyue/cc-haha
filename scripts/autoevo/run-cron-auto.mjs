// Real auto-trigger: the repo's own createCronScheduler fires on cron time and
// drives autoevo. No manual dispatch call is allowed in this script.
import { mkdirSync, writeFileSync } from 'node:fs'
import { assertIsolatedConfigDir } from './config-guard.ts'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { startCronBridge } from './cron-bridge.ts'
import { runTask } from './engine.ts'
import { loadLedger } from './ledger.ts'
import { issueRouterHealth, upstreamDiff } from './sources.ts'

const configDir = process.env.AUTOVEVO_CONFIG_DIR
if (!configDir) {
  console.error('AUTOVEVO_CONFIG_DIR is required')
  process.exit(2)
}
assertIsolatedConfigDir(configDir)
const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
mkdirSync(join(configDir, '.claude'), { recursive: true })

// Real scheduler file, real cron. '* * * * *' fires every minute.
const now = new Date()
// The real scheduler resolves <dir>/.claude/scheduled_tasks.json.
const taskFile = join(configDir, '.claude', 'scheduled_tasks.json')
const body = {
  tasks: [
    { id: 'autoevo-health', name: 'cchh-self-check', cron: '* * * * *', prompt: 'autoevo self check', createdAt: now.getTime(), recurring: true },
    { id: 'autoevo-upstream', name: 'cchh-upstream-watch', cron: '* * * * *', prompt: 'autoevo upstream watch', createdAt: now.getTime(), recurring: true },
  ],
  creations: {},
  schemaVersion: 1,
}
writeFileSync(taskFile, JSON.stringify(body, null, 2), 'utf8')

const fired = []
const bridge = startCronBridge({
  configDir,
  lockIdentity: 'autoevo-bridge-test',
  onFireTask: async (task) => {
    const source = task.name === 'cchh-self-check' ? 'health' : 'upstream'
    const rec = await runTask({
      root: REPO_ROOT,
      title: task.name,
      topic: source === 'health' ? 'self-check' : 'upstream-watch',
      input: { source, cron: task.cron, upstreamRef },
      maxAttempts: 2,
      checks: [(out) => ({ ok: out?.ok === true && out?.data != null, reason: 'source failed' })],
      run: async () => (source === 'health' ? issueRouterHealth(REPO_ROOT) : upstreamDiff(REPO_ROOT, upstreamRef)),
    })
    fired.push({ name: task.name, id: task.id, status: rec.status, attempts: rec.attempts })
  },
})

// Wait for the scheduler's own clock to reach the cron match.
const deadline = Date.now() + 90_000
while (fired.length < 2 && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 500))
}
bridge.stop()

console.log(JSON.stringify({
  fired,
  autoTriggered: fired.length >= 2,
  ledgerTasks: loadLedger(REPO_ROOT).tasks.length,
  taskFile,
}, null, 2))
process.exit(fired.length >= 2 ? 0 : 1)
