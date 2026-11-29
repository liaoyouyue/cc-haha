import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir, atomicWrite } from './state.ts'
import { ensureDir } from '../fs.ts'

export interface Lesson {
  id: string
  at: string
  tags: string[]
  content: string
  source_task: string
}

export function lessonsPath(): string {
  return join(stateDir(), 'lessons.json')
}

export function loadLessons(): Lesson[] {
  const p = lessonsPath()
  if (!existsSync(p)) return []
  return JSON.parse(readFileSync(p, 'utf8')) as Lesson[]
}

export function saveLessons(lessons: Lesson[]): void {
  atomicWrite(lessonsPath(), JSON.stringify(lessons, null, 2))
}

export function recordLesson(lesson: Omit<Lesson, 'id' | 'at'>): Lesson {
  const lessons = loadLessons()
  const rec: Lesson = {
    ...lesson,
    id: `lesson-${lesson.source_task}-${Date.now()}`,
    at: new Date().toISOString(),
  }
  lessons.push(rec)
  saveLessons(lessons)
  return rec
}

export function searchLessons(tags: string[], limit = 3): Lesson[] {
  const lessons = loadLessons()
  const scored = lessons
    .map((l) => ({ l, score: l.tags.filter((t) => tags.includes(t)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (a.l.at < b.l.at ? 1 : -1))
  return scored.slice(0, limit).map((x) => x.l)
}

export function ensureLessonsDir(): void {
  ensureDir(join(lessonsPath(), '..'))
}