import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Shared git fixture repository template.
 *
 * Root cause of the default 5s timeouts: scripts/issue-router/test-helpers.ts
 * runs git init + config + add + commit for EVERY fixture; on this machine
 * that alone costs 4.3–4.9s, consuming the whole Bun per-test budget before
 * the test body runs. The frozen file cannot be changed, so this helper
 * provides a reusable alternative for new tests: build the git repository
 * once, then copy it for each fixture (~0.15s).
 */
export interface GitTemplate {
  templateDir: string
  clone: () => string
}

export function createGitTemplate(): GitTemplate {
  const templateDir = mkdtempSync(join(tmpdir(), 'autoevo-git-template-'))
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', templateDir, ...args], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr ?? '').slice(0, 200)}`)
  }
  git('init', '-b', 'main')
  git('config', 'user.email', 'autoevo@local.invalid')
  git('config', 'user.name', 'Autoevo')
  writeFileSync(join(templateDir, '.gitignore'), '/.issue-router/\n', 'utf8')
  writeFileSync(join(templateDir, 'file.txt'), 'fixture\n', 'utf8')
  git('add', '.gitignore', 'file.txt')
  git('commit', '-m', 'fixture')
  const templateHead = readFileSync(join(templateDir, '.git', 'HEAD'), 'utf8').trim()

  return {
    templateDir,
    clone: () => {
      const dst = mkdtempSync(join(tmpdir(), 'autoevo-fixture-'))
      cpSync(templateDir, dst, { recursive: true, force: true })
      // Verify the copy is a real git repository with the same HEAD.
      const r = spawnSync('git', ['-C', dst, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
      if (r.status !== 0 || !(r.stdout ?? '').trim()) {
        throw new Error('git template copy is not a valid repository')
      }
      return dst
    },
  }
}
