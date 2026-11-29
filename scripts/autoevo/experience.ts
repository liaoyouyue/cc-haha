import { existsSync, readFileSync } from 'node:fs'
import { appendJsonl } from './fs.ts'
import { assertStateWritable, experiencePath } from './paths.ts'
import type { AutoevoExperience } from './types.ts'

export function recordExperience(_logicalRoot: string, exp: AutoevoExperience): void {
  assertStateWritable()
  appendJsonl(experiencePath(_logicalRoot), exp)
}

export function listExperiences(root: string): AutoevoExperience[] {
  const p = experiencePath(root)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line) as AutoevoExperience)
}

export function searchExperiences(root: string, query: string, limit = 5): AutoevoExperience[] {
  const q = query.toLowerCase()
  return listExperiences(root)
    .filter(e => e.taskTitle.toLowerCase().includes(q) || e.summary.toLowerCase().includes(q) || e.fingerprint.includes(q))
    .slice(-limit)
    .reverse()
}

export function searchByTopic(root: string, topic: string, limit = 5): AutoevoExperience[] {
  const t = topic.toLowerCase()
  return listExperiences(root)
    .filter(e => (e.topic ?? e.taskTitle).toLowerCase() === t)
    .slice(-limit)
    .reverse()
}
