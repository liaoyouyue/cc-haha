import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkDeployRoot, checkDeployTarget } from '../deploy-guard.ts'

let base = ''
let root = ''

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'depguard-'))
  root = join(base, 'deploy')
  mkdirSync(root, { recursive: true })
  process.env.AUTOVEVO_DEPLOY_ALLOWLIST = base
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
  delete process.env.AUTOVEVO_DEPLOY_ALLOWLIST
})

test('allows a root inside the whitelist', () => {
  const r = checkDeployRoot(root)
  expect(r.ok).toBe(true)
  expect(r.reason).toBe('ok')
})

test('rejects a root outside the whitelist', () => {
  const other = mkdtempSync(join(tmpdir(), 'depguard-other-'))
  try {
    const r = checkDeployRoot(other)
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('deploy_root_not_in_allowlist')
  } finally {
    rmSync(other, { recursive: true, force: true })
  }
})

test('rejects a path escaping the deploy root', () => {
  const r = checkDeployTarget(root, '../escape.txt')
  expect(r.ok).toBe(false)
  expect(r.reason).toBe('path_escape')
})

test('rejects a junction/symlink inside the deploy path', () => {
  // Create a link inside the deploy root that points outside it.
  const outside = join(base, 'outside')
  mkdirSync(outside, { recursive: true })
  const link = join(root, 'link-out')
  const mk = spawnSync('cmd', ['/c', 'mklink', '/J', link, outside], { encoding: 'utf8', timeout: 10000 })
  // On non-Windows or restricted rights, fall back to a directory symlink.
  if (mk.status !== 0 || !existsSync(link)) {
    try { symlinkSync(outside, link, 'junction') } catch { symlinkSync(outside, link, 'dir') }
  }
  expect(existsSync(link)).toBe(true)
  const r = checkDeployTarget(root, 'link-out/secret.txt')
  expect(r.ok).toBe(false)
  expect(r.reason).toBe('reparse_point_in_path')
})

test('allows a normal nested target path', () => {
  const r = checkDeployTarget(root, 'reports/nested/file.txt')
  expect(r.ok).toBe(true)
  expect(r.resolvedTarget).toContain('reports')
})
