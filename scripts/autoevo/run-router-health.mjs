// Health verification against a real, isolated Issue Router database.
// Builds the fixture with the real CLI, populates it with a real issue, then
// reads the state back through the same CLI the health source uses.
import { makeFixtureRepo, routerCall } from './router-fixture.mjs'
import { issueRouterHealth } from './sources.ts'
import { REPO_ROOT } from './paths.ts'

const fx = makeFixtureRepo()
const steps = []
const record = (name, res) => {
  steps.push({ name, code: res.code, ok: res.parsed?.ok === true })
  return res
}

record('install-exclude', routerCall(fx, 'install-exclude'))
record('init', routerCall(fx, 'init', { repository_id: '12345', repository: 'local/autoevo', required_checks: ['pr-quality-gate'] }))
record('configure', routerCall(fx, 'configure', { created_since: '2026-10-23T04:01:01.000Z', reference: 'fixture://policy' }))
record('observe', routerCall(fx, 'observe', {
  scan_id: 'scan-1',
  cursor_before: '',
  cursor_after: 'scan-1',
  complete: true,
  baseline: true,
  candidates: [{ number: 42, title: 'real issue from fixture', state: 'open', fingerprint: 'fp-42', updated_at: '2026-10-28T03:00:00.000Z', created_at: '2026-10-24T03:00:00.000Z' }],
}))
record('enqueue', routerCall(fx, 'enqueue', { number: 42, modules: ['autoevo'], branch: 'fix/issue-42-autoevo' }))

// Health source must now read the live isolated database.
const health = issueRouterHealth(REPO_ROOT, 120000, fx.primary)
const status = routerCall(fx, 'status')

console.log(JSON.stringify({
  steps,
  health,
  statusIssues: status.parsed?.result?.issues?.length ?? null,
  statusRuns: status.parsed?.result?.runs?.length ?? null,
  fixtureRepo: fx.primary,
}, null, 2))
process.exit(health.ok === true && health.data?.routerState === 'ready' ? 0 : 1)
