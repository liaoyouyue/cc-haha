import { createCronScheduler } from '../../src/utils/cronScheduler.ts'
import type { CronTask } from '../../src/utils/cronTasks.ts'
import { REPO_ROOT } from './paths.ts'

/**
 * Bridge to the repo's real scheduler. The scheduler owns cron parsing,
 * firing time computation, jitter, the per-project scheduler lock and
 * lastFiredAt persistence; autoevo only supplies the work.
 */
export type BridgeOptions = {
  configDir: string
  onFireTask: (task: CronTask) => void | Promise<void>
  filter?: (task: CronTask) => boolean
  lockIdentity?: string
  pollMs?: number
}

export function startCronBridge(opts: BridgeOptions): { stop: () => void } {
  const scheduler = createCronScheduler({
    dir: opts.configDir,
    lockIdentity: opts.lockIdentity ?? 'autoevo-bridge',
    isLoading: () => false,
    onFireTask: (task) => {
      void opts.onFireTask(task)
    },
    filter: opts.filter,
  })
  scheduler.start()
  return { stop: () => scheduler.stop() }
}
