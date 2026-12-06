import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../../Tool.js'
import { writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { clearLeaderTeamName, createTask, getTask, updateTask } from '../../utils/tasks.js'
import { TaskUpdateTool } from './TaskUpdateTool.js'

const teamName = 'task-review-gate'
const savedEnv = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_TASK_LIST_ID: process.env.CLAUDE_CODE_TASK_LIST_ID,
  USER_TYPE: process.env.USER_TYPE,
}
let root: string
let taskId: string
let context: ToolUseContext

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-review-gate-'))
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
  await updateTask(teamName, taskId, { metadata: { reviewRequired: true } })
  context = {
    getAppState: () => ({ teamContext: { teamName, teammates: { reviewer: { name: 'reviewer' } } } }),
    setAppState: () => {},
    abortController: new AbortController(),
  } as unknown as ToolUseContext
})

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  clearLeaderTeamName()
  await rm(root, { recursive: true, force: true })
})

test('a task marked reviewRequired cannot be completed before review', async () => {
  const result = await TaskUpdateTool.call({ taskId, status: 'completed' }, context)
  expect(result.data).toMatchObject({ success: false })
  expect(result.data.error).toContain('review')
  expect((await getTask(teamName, taskId))?.status).toBe('in_progress')
})

test('a task without reviewRequired still completes normally', async () => {
  const plainId = await createTask(teamName, { subject: 'Plain task', description: '', status: 'in_progress', owner: 'builder', blocks: [], blockedBy: [] })
  const result = await TaskUpdateTool.call({ taskId: plainId, status: 'completed' }, context)
  expect(result.data).toMatchObject({ success: true })
  expect((await getTask(teamName, plainId))?.status).toBe('completed')
})
