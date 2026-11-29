import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertStateWritable, stateRoot } from './paths.ts'

/**
 * Loop detection: the same tool with the same arguments repeated twice in a row
 * is a stuck loop, not progress. Record it so the next attempt switches
 * strategy instead of retrying the same call.
 */
export interface LoopGuardEntry {
  id: string
  tool: string
  argsHash: string
  count: number
  firstAt: string
  lastAt: string
  strategy: string
}

export function loopGuardPath(): string {
  return join(stateRoot(), 'loop-guard.json')
}

export function loadLoopGuard(): LoopGuardEntry[] {
  const p = loopGuardPath()
  if (!existsSync(p)) return []
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as LoopGuardEntry[]
  } catch {
    return []
  }
}

export function saveLoopGuard(entries: LoopGuardEntry[]): void {
  assertStateWritable()
  const p = loopGuardPath()
  const tmp = p + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8')
  try {
    renameSync(tmp, p)
  } catch {
    writeFileSync(p, JSON.stringify(entries, null, 2), 'utf8')
  }
}

export function loopKey(tool: string, args: unknown): string {
  return tool + '|' + JSON.stringify(args ?? null)
}

export const DEFAULT_SWITCH_STRATEGY =
  'switch strategy: delegate to a sub-agent, or inspect disk bytes instead of trusting rendered output'

/**
 * Record one call. Returns the entry and whether the loop threshold was hit.
 * Threshold is two identical consecutive calls: the first repeat is already
 * a signal that the previous attempt changed nothing.
 */
export function recordCall(
  tool: string,
  args: unknown,
  threshold = 2,
): { entry: LoopGuardEntry; tripped: boolean } {
  const key = loopKey(tool, args)
  const entries = loadLoopGuard()
  const previous = entries.reduce<LoopGuardEntry | undefined>((last, item) => !last || item.lastAt >= last.lastAt ? item : last, undefined)
  // 保持内部逻辑时间不倒退；同一时刻再按持久列表顺序判断，不修改系统时间。
  const now = new Date(Math.max(Date.now(), previous ? Date.parse(previous.lastAt) : 0)).toISOString()
  let entry = entries.find(e => e.id === key)
  if (!entry) {
    entry = { id: key, tool, argsHash: key, count: 0, firstAt: now, lastAt: now, strategy: DEFAULT_SWITCH_STRATEGY }
    entries.push(entry)
  }
  entry.count = previous?.id === key ? entry.count + 1 : 1
  entry.lastAt = now
  saveLoopGuard([...entries.filter(item => item.id !== key), entry])
  return { entry, tripped: entry.count >= threshold }
}
