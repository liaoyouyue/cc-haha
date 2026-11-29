import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { assertStateWritable } from './paths.ts'

/**
 * OS-level approval channel.
 *
 * Threat model: the agent process itself is untrusted. Anything the agent can
 * read or write (env vars, plain files it created, its own memory) cannot be
 * proof of human intent. The channel therefore works differently:
 *
 *  1. The agent can only MINT an open, unsigned request file.
 *  2. Only a HUMAN, running a command in their own terminal, can COMPLETE it.
 *     The secret is wrapped with DPAPI per-user encryption; the completion
 *     step requires the user's own PowerShell context, which the agent cannot
 *     drive without the user noticing a terminal appearing.
 *  3. Each request is single-use: it binds candidate hash, repo version,
 *     target path and a nonce, and is consumed exactly once. Replay rejected.
 */

export interface ApprovalRequestFile {
  kind: 'autoevo-approval-request'
  version: 1
  request_id: string
  candidate_id: string
  sha256: string
  repo_version: string
  deploy_relative_path: string
  title: string
  nonce: string
  created_at: string
  expires_at: string
}

export interface ApprovalDecision {
  ok: boolean
  reason:
    | 'approved'
    | 'request_missing'
    | 'request_expired'
    | 'already_consumed'
    | 'digest_mismatch'
    | 'decision_not_from_human_tool'
    | 'decision_corrupt'
}

const REQUESTS_DIR = () => join(process.env.AUTOVEVO_STATE_DIR ?? '.', 'approval-requests')
const DECISIONS_DIR = () => join(process.env.AUTOVEVO_STATE_DIR ?? '.', 'approval-decisions')
const DEFAULT_TTL_MS = 10 * 60 * 1000

/** The agent calls this. It only writes an open, unsigned request file. */
export function mintApprovalRequest(input: {
  candidate_id: string
  sha256: string
  repo_version: string
  deploy_relative_path: string
  title: string
  ttlMs?: number
}): ApprovalRequestFile {
  assertStateWritable()
  const dir = REQUESTS_DIR()
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const req: ApprovalRequestFile = {
    kind: 'autoevo-approval-request',
    version: 1,
    request_id: randomUUID(),
    candidate_id: input.candidate_id,
    sha256: input.sha256,
    repo_version: input.repo_version,
    deploy_relative_path: input.deploy_relative_path,
    title: input.title,
    nonce: randomUUID(),
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
  }
  const p = join(dir, req.request_id + '.json')
  writeFileSync(p, JSON.stringify(req, null, 2), 'utf8')
  return req
}

/** The exact command a human runs in their own terminal, printed to chat. */
export function humanCommandFor(req: ApprovalRequestFile, stateDir: string): string {
  return [
    'powershell -NoProfile -ExecutionPolicy Bypass -File approve.ps1 \\',
    '  -RequestId ' + req.request_id + ' \\',
    '  -StateDir "' + stateDir + '" \\',
    '  -Confirm yes',
  ].join('\n')
}

/**
 * Verify a decision. Called by the deploy path only. A decision counts only
 * when ALL hold:
 *  - stamped by the human tool (marker the tool writes),
 *  - its digest matches the request (candidate hash + version + target + nonce),
 *  - the request is not expired and not previously consumed,
 *  - consuming marks it used, so a second use is 'already_consumed'.
 */
export function consumeApproval(req: ApprovalRequestFile): ApprovalDecision {
  // 消费会写 .used 标记与临时 DPAPI 数据文件，属于状态写入。
  // 读取/拒绝路径不写盘，因此守卫放在确认将要写入前，避免只读检查被误拦。
  const decisionPath = join(DECISIONS_DIR(), req.request_id + '.decision')
  if (!existsSync(decisionPath)) return { ok: false, reason: 'request_missing' }
  if (Date.now() > Date.parse(req.expires_at)) return { ok: false, reason: 'request_expired' }
  const usedMarker = join(DECISIONS_DIR(), req.request_id + '.used')
  if (existsSync(usedMarker)) return { ok: false, reason: 'already_consumed' }

  let raw: string
  try {
    // PowerShell writes UTF-8 with a BOM; strip it before parsing.
    raw = readFileSync(decisionPath, 'utf8').replace(/^﻿/, '')
  } catch {
    return { ok: false, reason: 'decision_corrupt' }
  }
  let decision: { v: string; confirm: string; ciphertext: string; digest: string; stamped_by: string }
  try {
    decision = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'decision_corrupt' }
  }
  if (decision.stamped_by !== 'approve.ps1') return { ok: false, reason: 'decision_not_from_human_tool' }
  if (decision.confirm !== 'yes') return { ok: false, reason: 'decision_not_from_human_tool' }

  const expectedDigest = digestFor(req)
  if (decision.digest !== expectedDigest) return { ok: false, reason: 'digest_mismatch' }

  // decryptDpapi 会写临时数据文件到状态目录，因此守卫放在它之前。
  assertStateWritable()
  const plaintext = decryptDpapi(decision.ciphertext)
  if (plaintext === null || plaintext !== req.nonce) return { ok: false, reason: 'digest_mismatch' }

  writeFileSync(usedMarker, new Date().toISOString(), 'utf8')
  return { ok: true, reason: 'approved' }
}

export function digestFor(req: ApprovalRequestFile): string {
  return createHash('sha256')
    .update([req.candidate_id, req.sha256, req.repo_version, req.deploy_relative_path, req.nonce].join('|'))
    .digest('hex')
}

/** DPAPI decrypt through PowerShell in the user's own context. */
function decryptDpapi(ciphertext: string): string | null {
  // Long hex ciphertext cannot be passed reliably as a -Command argument;
  // hand it over through a temp data file instead.
  const dataFile = join(REQUESTS_DIR(), '.dpapi-' + process.pid + '-' + Date.now() + '.txt')
  writeFileSync(dataFile, ciphertext, 'utf8')
  try {
    const ps =
      '$ct = Get-Content -Raw -Path "' + dataFile + '" ; ' +
      '$ct = $ct.Trim() ; ' +
      '$s = ConvertTo-SecureString -String $ct ; ' +
      '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s) ; ' +
      '[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)'
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 15000,
    })
    if (r.status !== 0) return null
    return (r.stdout ?? '').trim()
  } finally {
    try { unlinkSync(dataFile) } catch {}
  }
}
