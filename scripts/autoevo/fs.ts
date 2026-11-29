import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true })
}

export function writeJsonAtomic(path: string, value: unknown): void {
  ensureDir(dirname(path))
  const tmp = path + '.tmp.' + process.pid + '.' + Date.now()
  const body = JSON.stringify(value, null, 2) + '\n'
  writeFileSync(tmp, body, 'utf8')
  renameSync(tmp, path)
}

export function readJsonOr<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  const raw = readFileSync(path, 'utf8')
  return JSON.parse(raw) as T
}

export function sha256File(path: string): string {
  const body = readFileSync(path)
  return createHash('sha256').update(body).digest('hex')
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function appendJsonl(path: string, value: unknown): void {
  ensureDir(dirname(path))
  const line = JSON.stringify(value) + '\n'
  writeFileSync(path, line, { flag: 'a', encoding: 'utf8' })
}
