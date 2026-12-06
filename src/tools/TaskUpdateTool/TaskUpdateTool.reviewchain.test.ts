import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../../Tool.js'
import { clearDynamicTeamContext, setDynamicTeamContext } from '../../utils/teammate.js'
import { writeTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { clearLeaderTeamName, createTask, getTask } from '../../utils/tasks.js'
import { TaskUpdateTool } from './TaskUpdateTool.js'

const teamName = 'task-review-chain'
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
  root = await mkdtemp(join(tmpdir(), 'task-review-chain-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.CLAUDE_CODE_TASK_LIST_ID = teamName
  process.env.USER_TYPE = 'ant'
  clearLeaderTeamName()
  await writeTeamFileAsync(teamName, {
    name: teamName, createdAt: 1, leadAgentId: `team-lead@${teamName}`,
    members: [
      { agentId: `builder@${teamName}`, name: 'builder', joinedAt: 1, tmuxPaneId: '', cwd: root, subscriptions: [] },
      { agentId: `reviewer@${teamName}`, name: 'reviewer', joinedAt: 1, tmuxPaneId: '', cwd: root, subscriptions: [] },
    ],
  })
  taskId = await createTask(teamName, { subject: 'Ship feature', description: '', status: 'in_progress', owner: 'builder', blocks: [], blockedBy: [] })
  context = {
    getAppState: () => ({ teamContext: { teamName, teammates: { builder: { name: 'builder' }, reviewer: { name: 'reviewer' } } } }),
    setAppState: () => {},
    abortController: new AbortController(),
  } as unknown as ToolUseContext
})

afterEach(async () => {
  clearDynamicTeamContext()
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  clearLeaderTeamName()
  await rm(root, { recursive: true, force: true })
})

test('a reviewer approves, then the owner completes the reviewed task', async () => {
  await TaskUpdateTool.call({ taskId, metadata: { reviewRequired: true } }, context)

  setDynamicTeamContext({ agentId: `reviewer@${teamName}`, agentName: 'reviewer', teamName, planModeRequired: false })
  const approved = await TaskUpdateTool.call({ taskId, metadata: { reviewApproved: true } }, context)
  expect(approved.data).toMatchObject({ success: true })

  setDynamicTeamContext({ agentId: `builder@${teamName}`, agentName: 'builder', teamName, planModeRequired: false })
  const completed = await TaskUpdateTool.call({ taskId, status: 'completed' }, context)
  expect(completed.data).toMatchObject({ success: true })
  expect((await getTask(teamName, taskId))?.status).toBe('completed')
})
