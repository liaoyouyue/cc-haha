import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadLoopGuard, recordCall } from '../recovery.ts'

let root = ''
let savedState: string | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'autoevo-consecutive-'))
  savedState = process.env.AUTOVEVO_STATE_DIR
  process.env.AUTOVEVO_STATE_DIR = root
})
afterEach(() => {
  setSystemTime()
  if (savedState === undefined) delete process.env.AUTOVEVO_STATE_DIR
  else process.env.AUTOVEVO_STATE_DIR = savedState
  rmSync(root, { recursive: true, force: true })
})

test('A-B-A不是连续重复，不得误报死循环且保留历史项', () => {
  expect(recordCall('Read', { file: 'a' }).tripped).toBe(false)
  expect(recordCall('Read', { file: 'b' }).tripped).toBe(false)
  const again = recordCall('Read', { file: 'a' })
  expect(again.tripped).toBe(false)
  expect(again.entry.count).toBe(1)
  expect(loadLoopGuard().length).toBe(2)
})

test('连续相同调用仍在第二次触发保护', () => {
  expect(recordCall('Read', { file: 'a' }).tripped).toBe(false)
  const again = recordCall('Read', { file: 'a' })
  expect(again.tripped).toBe(true)
  expect(again.entry.count).toBe(2)
})

test('系统时间回拨后仍按实际调用顺序判断连续重复', () => {
  setSystemTime(new Date('2026-11-25T00:00:02Z'))
  recordCall('Read', { file: 'a' })
  setSystemTime(new Date('2026-11-25T00:00:03Z'))
  recordCall('Read', { file: 'b' })
  setSystemTime(new Date('2026-11-25T00:00:01Z'))
  expect(recordCall('Read', { file: 'a' }).tripped).toBe(false)
  const again = recordCall('Read', { file: 'a' })
  expect(again.tripped).toBe(true)
  expect(again.entry.count).toBe(2)
})
