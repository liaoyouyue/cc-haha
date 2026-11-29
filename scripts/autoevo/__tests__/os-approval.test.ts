import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { mintApprovalRequest, consumeApproval, digestFor, humanCommandFor } from '../os-approval.ts'

let stateDir = ''

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'os-approval-'))
  stateDir = join(base, 'state')
  mkdirSync(stateDir, { recursive: true })
  process.env.AUTOVEVO_STATE_DIR = stateDir
})

afterEach(() => {
  rmSync(stateDir.replace(/state$/, ''), { recursive: true, force: true })
})

const mkReq = () =>
  mintApprovalRequest({
    candidate_id: 'cand-1',
    sha256: 'a'.repeat(64),
    repo_version: 'v1',
    deploy_relative_path: 'reports/x.md',
    title: 'deploy candidate',
  })

/** Run the human tool the way the user would: in their own PowerShell. */
function runHumanTool(stateDirLocal: string, requestId: string, confirm = 'yes') {
  const tool = join(process.cwd(), 'scripts', 'autoevo', 'approve.ps1')
  return spawnSync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tool, '-RequestId', requestId, '-StateDir', stateDirLocal, '-Confirm', confirm],
    { encoding: 'utf8', timeout: 30000 },
  )
}

test('agent cannot self-approve: no decision means denied', () => {
  const req = mkReq()
  const d = consumeApproval(req)
  expect(d.ok).toBe(false)
  expect(d.reason).toBe('request_missing')
})

test('agent forging a decision file is rejected (wrong stamped_by)', () => {
  const req = mkReq()
  const decisions = join(stateDir, 'approval-decisions')
  mkdirSync(decisions, { recursive: true })
  writeFileSync(join(decisions, req.request_id + '.decision'), JSON.stringify({
    v: 1, confirm: 'yes', ciphertext: 'x', digest: digestFor(req), stamped_by: 'agent',
  }), 'utf8')
  const d = consumeApproval(req)
  expect(d.ok).toBe(false)
  expect(d.reason).toBe('decision_not_from_human_tool')
})

test('agent forging with correct marker but no valid DPAPI ciphertext is rejected', () => {
  const req = mkReq()
  const decisions = join(stateDir, 'approval-decisions')
  mkdirSync(decisions, { recursive: true })
  writeFileSync(join(decisions, req.request_id + '.decision'), JSON.stringify({
    v: 1, confirm: 'yes', ciphertext: 'garbage', digest: digestFor(req), stamped_by: 'approve.ps1',
  }), 'utf8')
  const d = consumeApproval(req)
  expect(d.ok).toBe(false)
  expect(d.reason).toBe('digest_mismatch')
})

test('human tool approval round-trip works end to end', async () => {
  const req = mkReq()
  const r = runHumanTool(stateDir, req.request_id)
  expect(r.status).toBe(0)
  const d = consumeApproval(req)
  expect(d.ok).toBe(true)
  expect(d.reason).toBe('approved')
}, 60000)

test('approval is single-use: a replay is rejected', async () => {
  const req = mkReq()
  runHumanTool(stateDir, req.request_id)
  const first = consumeApproval(req)
  expect(first.ok).toBe(true)
  const replay = consumeApproval(req)
  expect(replay.ok).toBe(false)
  expect(replay.reason).toBe('already_consumed')
}, 60000)

test('expired request is rejected even with a valid decision', () => {
  const expired = mintApprovalRequest({
    candidate_id: 'cand-2',
    sha256: 'b'.repeat(64),
    repo_version: 'v1',
    deploy_relative_path: 'reports/y.md',
    title: 't',
    ttlMs: 1,
  })
  // Wait past expiry.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  runHumanTool(stateDir, expired.request_id)
  const d = consumeApproval(expired)
  expect(d.ok).toBe(false)
  expect(d.reason).toBe('request_expired')
})

test('decision bound to a different candidate is rejected', () => {
  const reqA = mkReq()
  const reqB = mintApprovalRequest({
    candidate_id: 'cand-other',
    sha256: 'c'.repeat(64),
    repo_version: 'v1',
    deploy_relative_path: 'reports/x.md',
    title: 't',
  })
  runHumanTool(stateDir, reqA.request_id)
  // Try to consume B's approval using A's decision.
  const decisions = join(stateDir, 'approval-decisions')
  const srcPath = join(decisions, reqA.request_id + '.decision')
  const dstPath = join(decisions, reqB.request_id + '.decision')
  writeFileSync(dstPath, readFileSync(srcPath, 'utf8'), 'utf8')
  const d = consumeApproval(reqB)
  expect(d.ok).toBe(false)
  expect(d.reason).toBe('digest_mismatch')
})

test('human command is printed for the user, not auto-executed', () => {
  const req = mkReq()
  const cmd = humanCommandFor(req, stateDir)
  expect(cmd).toContain('approve.ps1')
  expect(cmd).toContain(req.request_id)
  // No decision should exist just from minting.
  expect(existsSync(join(stateDir, 'approval-decisions', req.request_id + '.decision'))).toBe(false)
})