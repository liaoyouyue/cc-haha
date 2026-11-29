// Isolated Issue Router fixture: builds a real router database inside a
// throwaway git repo, then exercises the real CLI (init/configure/observe/
// enqueue/claim/status) so the health source reads a live state.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT } from './paths.ts'

const repoRoot = process.env.AUTOVEVO_REPO_ROOT ?? REPO_ROOT
const cli = join(repoRoot, 'scripts', 'issue-router', 'cli.ts')

export function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'autoevo-router-'))
  const primary = join(root, 'primary')
  mkdirSync(primary, { recursive: true })
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: root,
    USERPROFILE: root,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Autoevo',
    GIT_AUTHOR_EMAIL: 'autoevo@local.invalid',
    GIT_COMMITTER_NAME: 'Autoevo',
    GIT_COMMITTER_EMAIL: 'autoevo@local.invalid',
  }
  const git = (...args) => {
    const r = spawnSync('git', ['-C', primary, ...args], { encoding: 'utf8', env })
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr ?? ''))
    return (r.stdout ?? '').trim()
  }
  git('init', '-b', 'main')
  writeFileSync(join(primary, '.gitignore'), '/.issue-router/\n')
  writeFileSync(join(primary, 'file.txt'), 'fixture\n')
  git('add', '.gitignore', 'file.txt')
  git('commit', '-m', 'fixture')
  return { root, primary, env, git }
}

export function routerCall(fixture, command, payload = {}) {
  const inputFile = join(fixture.root, 'req-' + command + '.json')
  writeFileSync(inputFile, JSON.stringify({ command, ...payload }), 'utf8')
  const r = spawnSync(process.execPath, ['--no-env-file', cli, command, '--cwd', fixture.primary, '--input', inputFile], {
    cwd: fixture.primary,
    encoding: 'utf8',
    env: fixture.env,
    timeout: 60000,
  })
  let parsed = null
  try { parsed = JSON.parse((r.stdout ?? '').trim()) } catch { parsed = null }
  return { code: r.status ?? -1, parsed, raw: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }
}
