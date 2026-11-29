// Real-data run: the dispatcher reads a real scheduled_tasks.json (written by
// the repo's own CronService into an isolated config dir), fires on the real
// cron grammar, and executes the real Issue Router CLI + real git diff.
import { mkdirSync, writeFileSync } from 'node:fs'
import { assertIsolatedConfigDir } from './config-guard.ts'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { dispatch } from './scheduler.ts'

const configDir = process.env.AUTOVEVO_CONFIG_DIR
if (!configDir) {
  console.error('AUTOVEVO_CONFIG_DIR is required (isolated config dir)')
  process.exit(2)
}
assertIsolatedConfigDir(configDir)
mkdirSync(configDir, { recursive: true })

// Write the host scheduler file in the real format the CronService uses.
const minute = process.env.AUTOVEVO_CRON_MINUTE ?? '* * * * *'
const now = new Date()
const taskFile = join(configDir, 'scheduled_tasks.json')
const body = {
  tasks: [
    {
      id: 'autoevo-health',
      name: 'cchh-self-check',
      cron: minute,
      prompt: 'autoevo self check',
      createdAt: now.getTime(),
      recurring: true,
    },
    {
      id: 'autoevo-upstream',
      name: 'cchh-upstream-watch',
      cron: minute,
      prompt: 'autoevo upstream watch',
      createdAt: now.getTime(),
      recurring: true,
    },
  ],
  creations: {},
  schemaVersion: 1,
}
writeFileSync(taskFile, JSON.stringify(body, null, 2), 'utf8')

const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
const report = await dispatch({
  repoRoot: REPO_ROOT,
  configDir,
  upstreamRef,
  now: new Date(),
})
console.log(JSON.stringify(report, null, 2))
process.exit(0)
