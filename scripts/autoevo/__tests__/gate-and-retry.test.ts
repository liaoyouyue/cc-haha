import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Modules are loaded dynamically per assertion so AUTOVEVO_STATE_DIR set in
// beforeEach takes effect (a static import would freeze the first spelling).
const evaluateApproval = (...a: any[]) => require('../approval-gate.ts').evaluateApproval(...a)
const recordHumanConfirmation = (...a: any[]) => require('../approval-gate.ts').recordHumanConfirmation(...a)
const proposalFor = (...a: any[]) => require('../approval-gate.ts').proposalFor(...a)
const registerCandidate = (...a: any[]) => require('../lib/gate.ts').registerCandidate(...a)
const deployCandidate = (...a: any[]) => require('../lib/gate.ts').deployCandidate(...a)
const runTask = (...a: any[]) => require('../engine.ts').runTask(...a)
const loadLedger = (...a: any[]) => require('../ledger.ts').loadLedger(...a)
const acquireLock = (...a: any[]) => require('../lock.ts').acquireLock(...a)

let stateDir = ''
let deployDir = ''

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'autoevo-gate-'))
  stateDir = join(base, 'state')
  deployDir = join(base, 'deploy')
  process.env.AUTOVEVO_STATE_DIR = stateDir
  process.env.AUTOVEVO_DEPLOY_ROOT = deployDir
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(deployDir, { recursive: true })
  // The human-side token; without it a confirmation is refused.
  process.env.AUTOVEVO_APPROVAL_TOKEN = 'test-token'
  // Deploy-root whitelist points at the isolated temp base.
  process.env.AUTOVEVO_DEPLOY_ALLOWLIST = stateDir.replace(/state$/, '')
  // Deployment is manual-only by default; tests exercise the isolated drill.
  process.env.AUTOVEVO_DEPLOY_MODE = 'isolated-drill'
})

afterEach(() => {
  rmSync(stateDir.replace(/state$/, ''), { recursive: true, force: true })
  delete process.env.AUTOVEVO_DEPLOY_ALLOWLIST
  delete process.env.AUTOVEVO_DEPLOY_MODE
})

const cand = (payload: string, sha: string, version = 'v1') =>
  registerCandidate({
    candidate_id: 'c-' + sha.slice(0, 8),
    sha256: sha,
    repo_version: version,
    deploy_relative_path: 'reports/x.md',
    payload,
  })

describe('approval gate', () => {
  test('denies without a confirmation', async () => {
    const payload = 'p'
    const sha = createHash('sha256').update(payload).digest('hex')
    const r = deployCandidate(cand(payload, sha))
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('confirmation_missing')
  })

  test('refuses an agent-authored confirmation', async () => {
    const payload = 'p2'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    const rec = recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'agent',
      token: 'test-token',
      question: 'q',
      answer: 'yes',
    })
    expect(rec.ok).toBe(false)
    expect(deployCandidate(c).ok).toBe(false)
  })

  test('binds hash and version', async () => {
    const payload = 'p3'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: '0'.repeat(64),
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'test-token',
      question: 'q',
      answer: 'yes',
    })
    expect(evaluateApproval({ candidate_id: c.candidate_id, sha256: c.sha256, repo_version: c.repo_version, title: 't', target: 'x' }).reason).toBe('hash_mismatch')
    recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: 'other',
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'test-token',
      question: 'q',
      answer: 'yes',
    })
    expect(evaluateApproval({ candidate_id: c.candidate_id, sha256: c.sha256, repo_version: c.repo_version, title: 't', target: 'x' }).reason).toBe('version_mismatch')
  })

  test('deploys only after a matching human confirmation', async () => {
    const payload = 'p4'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'test-token',
      question: proposalFor({ candidate_id: c.candidate_id, sha256: c.sha256, repo_version: c.repo_version, title: 't', target: 'x' }),
      answer: '确认',
    })
    const r = deployCandidate(c)
    expect(r.ok).toBe(true)
    expect(readFileSync(r.target as string, 'utf8')).toBe(payload)
  })

  test('rejects a payload whose hash does not match the candidate', async () => {
    const payload = 'p5'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'test-token',
      question: 'q',
      answer: '确认',
    })
    const tampered = { ...c, payload: 'tampered' }
    const r = deployCandidate(tampered)
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('payload_hash_mismatch')
  })

  test('rejects a deploy path that escapes the deploy root', async () => {
    const payload = 'p6'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = registerCandidate({
      candidate_id: 'escape',
      sha256: sha,
      repo_version: 'v1',
      deploy_relative_path: '../escaped.md',
      payload,
    })
    recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'test-token',
      question: 'q',
      answer: '确认',
    })
    const r = deployCandidate(c)
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('path_escape')
  })
})

describe('engine retry and completion semantics', () => {
  test('refuses to complete without semantic checks', async () => {
    const rec = await runTask({
      root: stateDir,
      title: 'no-checks',
      input: { a: 1 },
      maxAttempts: 1,
      run: async () => ({ ok: true }),
    })
    expect(rec.status).toBe('failed')
    expect(String(rec.lastError)).toContain('no semantic checks')
  })

  test('failed task can be retried later', async () => {
    let calls = 0
    const opts = {
      root: stateDir,
      title: 'retryable',
      input: { a: 2 },
      maxAttempts: 1,
      checks: [(o: any) => ({ ok: o?.ok === true, reason: 'not ok' })],
      run: async () => {
        calls++
        return { ok: false }
      },
    }
    const first = await runTask(opts)
    expect(first.status).toBe('failed')
    const second = await runTask({ ...opts, run: async () => { calls++; return { ok: true } } })
    expect(second.status).toBe('completed')
    expect(calls).toBe(2)
  })

  test('completed fingerprint is reused instead of rerun', async () => {
    let calls = 0
    const opts = {
      root: stateDir,
      title: 'dedup',
      input: { a: 3 },
      maxAttempts: 1,
      checks: [(o: any) => ({ ok: o?.ok === true, reason: 'not ok' })],
      run: async () => { calls++; return { ok: true } },
    }
    await runTask(opts)
    await runTask(opts)
    expect(calls).toBe(1)
  })
})

describe('lock recovery', () => {
  test('reclaims a lock whose holder process is gone', async () => {
    // The lock file must be placed where acquireLock actually looks:
    // the scoped lock path derived from the current state root.
    const { scopedLockPath } = require('../paths.ts')
    const lockFile = scopedLockPath(stateDir, 'task-dead')
    mkdirSync(dirname(lockFile), { recursive: true })
    writeFileSync(
      lockFile,
      JSON.stringify({ workerId: 'dead', pid: 999999, acquiredAt: new Date().toISOString() }),
      'utf8'
    )
    expect(existsSync(lockFile)).toBe(true)
    const release = await acquireLock(stateDir, 'live', 1500, 'task-dead')
    expect(release).toBeTruthy()
    release()
  })

  test('does not steal a lock held by a live process', async () => {
    const { scopedLockPath } = require('../paths.ts')
    const lockFile = scopedLockPath(stateDir, 'task-live')
    mkdirSync(dirname(lockFile), { recursive: true })
    writeFileSync(
      lockFile,
      JSON.stringify({ workerId: 'other', pid: process.pid, acquiredAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() }),
      'utf8'
    )
    // A live holder keeps its lock even after the TTL.
    let denied = false
    try {
      await acquireLock(stateDir, 'live2', 300, 'task-live')
    } catch {
      denied = true
    }
    expect(denied).toBe(true)
  })
})

describe('approval cannot be self-signed', () => {
  test('refuses a confirmation when the approval channel is absent', () => {
    const saved = process.env.AUTOVEVO_APPROVAL_TOKEN
    delete process.env.AUTOVEVO_APPROVAL_TOKEN
    const payload = 'p7'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    const rec = recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'anything',
      question: 'q',
      answer: 'yes',
    })
    expect(rec.ok).toBe(false)
    expect(rec.reason).toBe('approval_channel_missing')
    process.env.AUTOVEVO_APPROVAL_TOKEN = saved
  })

  test('refuses a wrong token even when the answer claims a human', () => {
    const payload = 'p8'
    const sha = createHash('sha256').update(payload).digest('hex')
    const c = cand(payload, sha)
    const rec = recordHumanConfirmation({
      candidate_id: c.candidate_id,
      sha256: c.sha256,
      repo_version: c.repo_version,
      confirmed_at: new Date().toISOString(),
      confirmed_by: 'user',
      token: 'guessed',
      question: 'q',
      answer: 'yes',
    })
    expect(rec.ok).toBe(false)
    expect(rec.reason).toBe('approval_token_mismatch')
    expect(deployCandidate(c).ok).toBe(false)
  })
})
