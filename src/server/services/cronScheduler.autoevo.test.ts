import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { CronService, type CronTask } from './cronService.js'

let root: string
let savedEnv: NodeJS.ProcessEnv
let homedirSpy: ReturnType<typeof spyOn>
const dispatched: string[] = []

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(os.tmpdir(), 'cron-autoevo-')))
  await mkdir(join(root, 'project'), { recursive: true })
  savedEnv = { ...process.env }
  const environment = createSandboxedTestEnvironment(root, {
    CC_HAHA_LOCAL_INDEX: 'off',
    CLAUDE_CLI_PATH: join(root, 'fixture-cli.ts'),
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  homedirSpy = spyOn(os, 'homedir').mockReturnValue(root)
  dispatched.length = 0
})

afterEach(async () => {
  await migrationMaintenance.drain()
  homedirSpy.mockRestore()
  mock.restore()
  migrationMaintenance.resetForTests()
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  await rm(root, { recursive: true, force: true })
})

// The hook imports this module lazily; mock the same resolved specifier.
mock.module('../../../scripts/autoevo/dispatch-one.ts', () => ({
  runAutoevoTaskByName: async (name: string) => {
    dispatched.push(name)
    return { name, status: 'completed', attempts: 1 }
  },
  recoverAutoevoOnce: () => false,
  isAutoevoTaskName: (name?: string) => name === 'cchh-self-check' || name === 'cchh-upstream-watch',
}))

async function until(check: () => boolean) {
  const deadline = performance.now() + 3000
  while (!check() && performance.now() < deadline) await Bun.sleep(10)
  expect(check()).toBe(true)
}

function stubExecute(scheduler: any, seen: string[]) {
  spyOn(scheduler, 'executeTask').mockImplementation(((task: CronTask) => {
    seen.push(task.name ?? task.id)
    return Promise.resolve({ id: task.id } as any)
  }) as any)
}

test('autoevo tasks run in-process, normal tasks still use executeTask', async () => {
  const cron = new CronService()
  await cron.createTask({
    cron: '* * * * *', prompt: 'fixture autoevo', name: 'cchh-self-check',
    recurring: true, folderPath: join(root, 'project'),
    notification: { enabled: false, channels: [] },
  })
  await cron.createTask({
    cron: '* * * * *', prompt: 'fixture normal', name: 'normal-task',
    recurring: true, folderPath: join(root, 'project'),
    notification: { enabled: false, channels: [] },
  })
  const { CronScheduler } = await import('./cronScheduler.js')
  const scheduler = new CronScheduler(cron)
  const executed: string[] = []
  stubExecute(scheduler, executed)
  const now = new Date(2026, 10, 25, 12, 0, 5)

  await scheduler.tick(now)
  await until(() => dispatched.length === 1 && executed.length === 1)
  expect(dispatched).toEqual(['cchh-self-check'])
  expect(executed).toEqual(['normal-task'])
})

test('same minute and a second scheduler instance do not re-fire', async () => {
  const cron = new CronService()
  await cron.createTask({
    cron: '* * * * *', prompt: 'fixture autoevo', name: 'cchh-upstream-watch',
    recurring: true, folderPath: join(root, 'project'),
    notification: { enabled: false, channels: [] },
  })
  const { CronScheduler } = await import('./cronScheduler.js')
  const now = new Date(2026, 10, 25, 12, 1, 5)
  const first = new CronScheduler(cron)
  const firstExecuted: string[] = []
  stubExecute(first, firstExecuted)
  await first.tick(now)
  await until(() => dispatched.length === 1)
  await first.tick(now)
  await Bun.sleep(80)
  expect(dispatched.length).toBe(1)

  // Fresh instance reads the persisted lastFiredAt and must skip this minute.
  const second = new CronScheduler(cron)
  const secondExecuted: string[] = []
  stubExecute(second, secondExecuted)
  await second.tick(now)
  await Bun.sleep(120)
  expect(dispatched.length).toBe(1)
  expect(secondExecuted).toEqual([])
  expect(firstExecuted).toEqual([])
})
