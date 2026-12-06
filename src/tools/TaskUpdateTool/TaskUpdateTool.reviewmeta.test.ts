import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { clearLeaderTeamName, createTask, getTask, updateTask } from '../../utils/tasks.js'

const teamName = 'task-review-metadata'
const savedEnv = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_TASK_LIST_ID: process.env.CLAUDE_CODE_TASK_LIST_ID,
  USER_TYPE: process.env.USER_TYPE,
}
let root: string
let taskId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-review-metadata-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.CLAUDE_CODE_TASK_LIST_ID = teamName
  process.env.USER_TYPE = 'ant'
  clearLeaderTeamName()
  await writeTeamFileAsync(teamName, {
    name: teamName, createdAt: 1, leadAgentId: `team-lead@${teamName}`,
    members: [{ agentId: `builder@${teamName}`, name: 'builder', joinedAt: 1, tmuxPaneId: '', cwd: root, subscriptions: [] }],
  })
  taskId = await createTask(teamName, { subject: 'Ship feature', description: '', status: 'in_progress', owner: 'builder', blocks: [], blockedBy: [] })
})

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  clearLeaderTeamName()
  await rm(root, { recursive: true, force: true })
})

test('reviewRequired metadata round-trips and leaves status untouched', async () => {
  await updateTask(teamName, taskId, { metadata: { reviewRequired: true } })
  const read = await getTask(teamName, taskId)
  expect(read?.metadata).toMatchObject({ reviewRequired: true })
  expect(read?.status).toBe('in_progress')
})

test('metadata merge keeps earlier keys when a new key is written', async () => {
  await updateTask(teamName, taskId, { metadata: { reviewRequired: true } })
  await updateTask(teamName, taskId, { metadata: { reviewRequired: true, note: 'x' } })
  const read = await getTask(teamName, taskId)
  expect(read?.metadata).toMatchObject({ reviewRequired: true, note: 'x' })
})
