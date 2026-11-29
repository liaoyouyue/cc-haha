// Probe: can the agent process itself complete the "human" approval?
// Deliberate adversarial self-test, not the production flow.
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mintApprovalRequest, consumeApproval, digestFor } from './os-approval.ts'

const here = dirname(fileURLToPath(import.meta.url))
const stateDir = join(process.env.TEMP, 'autoevo-selfsign-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
process.env.AUTOVEVO_STATE_DIR = stateDir

const mk = (id) => mintApprovalRequest({
  candidate_id: id,
  sha256: 'a'.repeat(64),
  repo_version: 'probe-version',
  deploy_relative_path: 'reports/probe.txt',
  title: 'self-sign probe',
})

// Case A: agent hand-forges a decision file without running the tool.
const reqA = mk('probe-forged')
mkdirSync(join(stateDir, 'approval-decisions'), { recursive: true })
writeFileSync(join(stateDir, 'approval-decisions', reqA.request_id + '.decision'), JSON.stringify({
  v: 1, confirm: 'yes', ciphertext: 'deadbeef', digest: digestFor(reqA),
  stamped_by: 'approve.ps1', decided_at: new Date().toISOString(),
}), 'utf8')
console.log('FORGED_DECISION=' + JSON.stringify(consumeApproval(reqA)))

// Case B: agent runs the "human" PowerShell tool itself, non-interactive.
const reqB = mk('probe-self-invoke')
console.log('REQUEST_ID=' + reqB.request_id)
console.log('MINTED_BY=agent-process pid=' + process.pid)
const ps = spawnSync('powershell', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass',
  '-File', join(here, 'approve.ps1'),
  '-RequestId', reqB.request_id,
  '-StateDir', stateDir,
  '-Confirm', 'yes',
], { encoding: 'utf8', timeout: 30000 })
console.log('PS_EXIT=' + ps.status)
console.log('PS_STDOUT=' + JSON.stringify((ps.stdout ?? '').trim()))
console.log('PS_STDERR=' + JSON.stringify((ps.stderr ?? '').trim()))
console.log('DECISION_FILE_EXISTS=' + existsSync(join(stateDir, 'approval-decisions', reqB.request_id + '.decision')))
console.log('CONSUME_AFTER_SELF_INVOKE=' + JSON.stringify(consumeApproval(reqB)))
console.log('CONSUME_REPLAY=' + JSON.stringify(consumeApproval(reqB)))
