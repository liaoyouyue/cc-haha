import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './lib/state.ts'
import { ensureDir } from './fs.ts'
import { assertStateWritable } from './paths.ts'
import { appendFileSync } from 'node:fs'

/**
 * Approval gate. Reuses the repo's existing confirmation convention
 * (action-gate: proposal -> human nod -> ledger): an approval is only valid
 * when a human confirmation record exists that binds BOTH the candidate
 * content hash and the target repository version. The agent cannot mint one.
 */

export interface CandidateRef {
  candidate_id: string
  sha256: string
  repo_version: string
  title: string
  target: string
}

export interface HumanConfirmation {
  candidate_id: string
  sha256: string
  repo_version: string
  confirmed_at: string
  confirmed_by: string
  question: string
  answer: string
  /** Secret held only by the human side; proves the record is not agent-authored. */
  token: string
  ledger_ref?: string
}

export interface GateDecision {
  ok: boolean
  reason:
    | 'approved'
    | 'confirmation_missing'
    | 'hash_mismatch'
    | 'version_mismatch'
    | 'candidate_id_mismatch'
    | 'not_confirmed'
}

export function confirmationsDir(): string {
  return join(stateDir(), 'confirmations')
}

export function confirmationsPath(): string {
  return join(confirmationsDir(), 'human-confirmations.jsonl')
}

/**
 * Record a human confirmation. The caller must supply the answer text from
 * the user; `approved_by` must not be the agent itself.
 */
/**
 * Record a human confirmation.
 *
 * A string field cannot prove a human approved: any process can write one.
 * The confirmation therefore must be accompanied by a secret that only the
 * human side holds (AUTOVEVO_APPROVAL_TOKEN). Without it the record is
 * refused, so the agent cannot approve its own candidate even if it claims
 * to be the user.
 */
export function recordHumanConfirmation(
  confirmation: HumanConfirmation,
): { ok: boolean; reason: string } {
  if (!confirmation.answer || !confirmation.answer.trim()) {
    return { ok: false, reason: 'not_confirmed' }
  }
  const approver = confirmation.confirmed_by.trim().toLowerCase()
  if (approver === 'agent' || approver === 'autoevo' || approver === 'self') {
    return { ok: false, reason: 'not_confirmed' }
  }
  const expected = process.env.AUTOVEVO_APPROVAL_TOKEN
  if (!expected) {
    return { ok: false, reason: 'approval_channel_missing' }
  }
  if (confirmation.token !== expected) {
    return { ok: false, reason: 'approval_token_mismatch' }
  }
  assertStateWritable()
  ensureDir(confirmationsDir())
  const line = JSON.stringify(confirmation) + '\n'
  appendFileSync(confirmationsPath(), line, 'utf8')
  return { ok: true, reason: 'confirmed' }
}

export function loadConfirmations(): HumanConfirmation[] {
  const p = confirmationsPath()
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line) as HumanConfirmation)
}

/**
 * Gate decision for a candidate. Approval requires a matching human
 * confirmation: same candidate id, same content hash, same target version.
 */
export function evaluateApproval(cand: CandidateRef): GateDecision {
  const all = loadConfirmations()
  if (all.length === 0) return { ok: false, reason: 'confirmation_missing' }
  const byCandidate = all.filter(c => c.candidate_id === cand.candidate_id)
  if (byCandidate.length === 0) return { ok: false, reason: 'confirmation_missing' }
  const matching = byCandidate.filter(c => c.sha256 === cand.sha256)
  if (matching.length === 0) return { ok: false, reason: 'hash_mismatch' }
  const versioned = matching.filter(c => c.repo_version === cand.repo_version)
  if (versioned.length === 0) return { ok: false, reason: 'version_mismatch' }
  const confirmed = versioned.filter(c => c.answer && c.answer.trim().length > 0)
  if (confirmed.length === 0) return { ok: false, reason: 'not_confirmed' }
  return { ok: true, reason: 'approved' }
}

/** Proposal text the agent shows the user before asking for a nod. */
export function proposalFor(cand: CandidateRef): string {
  return [
    '动作：应用候选 ' + cand.candidate_id + ' 到 ' + cand.target,
    '理由：' + cand.title,
    '候选哈希：' + cand.sha256,
    '目标版本：' + cand.repo_version,
    '可逆：是；回滚：删除已落地文件并撤销对应账本记录',
  ].join('\n')
}
