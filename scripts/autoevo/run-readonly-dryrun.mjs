// Read-only dry-run on the real repo: runs the two real sources, writes only
// to the isolated state dir in TEMP. Never touches ~/.claude or the app.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'
import { issueRouterHealth, upstreamDiff } from './sources.ts'

const state = process.env.AUTOVEVO_STATE_DIR
if (!state) { console.error('AUTOVEVO_STATE_DIR required'); process.exit(2) }
mkdirSync(state, { recursive: true })

const upstreamRef = process.env.AUTOVEVO_UPSTREAM_REF ?? 'upstream/main'
const health = issueRouterHealth(REPO_ROOT)
const upstream = upstreamDiff(REPO_ROOT, upstreamRef)
const result = {
  repoRoot: REPO_ROOT,
  health: { ok: health.ok, detail: health.detail, routerState: health.data?.routerState ?? null },
  upstream: { ok: upstream.ok, detail: upstream.detail, changedFiles: (upstream.data?.changedFiles ?? []).length },
  writesToFormalInstance: false,
}
console.log(JSON.stringify(result, null, 2))
