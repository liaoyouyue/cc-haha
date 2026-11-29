import { homedir } from 'node:os'
import { relative, resolve } from 'node:path'

/**
 * Guard for the scheduler config directory. Autoevo must never write the
 * user's real ~/.claude/scheduled_tasks.json: an override that points into
 * the home directory is refused.
 */
export function assertIsolatedConfigDir(configDir: string): void {
  if (!configDir) throw new Error('autoevo config dir is required')
  const target = resolve(configDir)
  const home = resolve(homedir())
  const rel = relative(home, target)
  const insideHome = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  if (insideHome) {
    throw new Error('refusing to use a path inside the home directory as the autoevo config dir: ' + target)
  }
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:/.test(p)
}
