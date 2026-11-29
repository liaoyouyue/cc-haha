import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('状态命令按任务ID返回真实状态、尝试次数和上限', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoevo-cli-status-'))
  const state = join(root, 'state')
  mkdirSync(state)
  try {
    const timestamp = '2026-11-25T00:00:00.000Z'
    writeFileSync(join(state, 'ledger.json'), JSON.stringify({
      version: 1, locks: {}, tasks: [
        { id: 'done', fingerprint: 'fp-done', title: 'completed task', status: 'completed', attempts: 1, maxAttempts: 2, createdAt: timestamp, updatedAt: timestamp },
        { id: 'failed', fingerprint: 'fp-failed', title: 'failed task', status: 'failed', attempts: 2, maxAttempts: 2, createdAt: timestamp, updatedAt: timestamp },
      ],
    }))
    const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '..', 'cli.ts'), 'status'], {
      env: { ...process.env, AUTOVEVO_STATE_DIR: state }, stdout: 'pipe', stderr: 'pipe',
    })
    expect(result.exitCode).toBe(0)
    const output = JSON.parse(result.stdout.toString())
    expect(output.ledger).toEqual({
      done: { title: 'completed task', status: 'completed', attempts: 1, max: 2 },
      failed: { title: 'failed task', status: 'failed', attempts: 2, max: 2 },
    })
    expect(output.lessons_count).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 15000)
