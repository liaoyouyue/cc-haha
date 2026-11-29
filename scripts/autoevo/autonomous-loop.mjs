// Unattended two-round autonomous loop: no human input between rounds.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadLedger } from './ledger.ts'
import { listExperiences } from './experience.ts'
import { loadConfirmations } from './approval-gate.ts'

import { REPO_ROOT as root } from './paths.ts'
const stateDir = process.env.AUTOVEVO_STATE_DIR ?? join(process.env.TEMP ?? '.', 'cchh-evidence', 'autoevo-state')
const deployRoot = process.env.AUTOVEVO_DEPLOY_ROOT ?? join(process.env.TEMP ?? '.', 'cchh-evidence', 'autoevo-deploy-root')
const repoVersion = process.env.AUTOVEVO_REPO_VERSION ?? 'local-head'

function runScript(name) {
  const scriptPath = join(root, 'scripts', 'autoevo', name)
  const r = spawnSync(process.execPath, ['--no-env-file', scriptPath], {
    cwd: root,
    env: { ...process.env, AUTOVEVO_STATE_DIR: stateDir, AUTOVEVO_DEPLOY_ROOT: deployRoot, AUTOVEVO_REPO_VERSION: repoVersion },
    encoding: 'utf8',
    timeout: 300000,
  })
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }
}

function main() {
  const summary = []
  const r1 = runScript('round1.mjs')
  summary.push({ round: 1, exit: r1.code, output: r1.out })
  if (r1.code !== 0) {
    console.log(JSON.stringify({ summary, error: r1.err }, null, 2))
    process.exit(1)
  }
  // no human step here: round 2 starts automatically
  const r2 = runScript('round2.mjs')
  summary.push({ round: 2, exit: r2.code, output: r2.out })
  if (r2.code !== 0) {
    console.log(JSON.stringify({ summary, error: r2.err }, null, 2))
    process.exit(1)
  }
  const ledger = loadLedger(root)
  const exps = listExperiences(root)
  const approvals = loadConfirmations()
  console.log(JSON.stringify({
    summary,
    final_ledger: ledger.tasks.map(t => ({ title: t.title, status: t.status, attempts: t.attempts })),
    experience_count: exps.length,
    experience_topics: exps.map(e => e.topic ?? e.taskTitle),
    approvals: approvals.map(a => ({ sha: a.sha256.slice(0, 12), status: a.status, repo_version: a.repo_version })),
    deploy_artifact_exists: existsSync(join(deployRoot, 'reports', 'round2.md')),
  }, null, 2))
  process.exit(0)
}

main()
