import { afterEach, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import * as sources from '../sources.ts'
import { triageUpstream } from '../upstream-triage.ts'

let gitSpy: ReturnType<typeof spyOn> | undefined
let spawnSpy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  gitSpy?.mockRestore()
  spawnSpy?.mockRestore()
  gitSpy = undefined
  spawnSpy = undefined
})

function fixture(commitFiles: string[], dirty = '') {
  // 只替换Git进程边界，分类器使用真实实现；不创建提交或读取网络。
  gitSpy = spyOn(sources, 'runGit').mockImplementation((_cwd, args) => {
    let out = ''
    if (args[0] === 'rev-parse') out = args.includes('HEAD') ? 'local-head' : 'upstream-head'
    else if (args[0] === 'status') out = dirty
    else if (args[0] === 'diff' && args.includes('--name-status')) out = 'M\tsrc/work.ts'
    else if (args[0] === 'diff') out = '1\t1\tsrc/work.ts'
    else if (args[0] === 'log') out = 'fixture-sha\u001ffix: preserve behavior'
    else if (args[0] === 'rev-list') out = '1'
    else if (args[0] === 'diff-tree') out = commitFiles.join('\n')
    return { code: 0, out, err: '' }
  })
  return triageUpstream('fixture-root', 'upstream-ref')
}

test('每个提交自带的测试不因未出现在总净差异里而被漏判', async () => {
  const report = await fixture(['src/work.ts', 'src/work.test.ts'])
  expect(report.topCandidates.length).toBe(1)
  expect(report.topCandidates[0]!.reasons).toContain('自带测试')
  expect(report.topCandidates[0]!.reasons).not.toContain('缺测试')
})

test('提交触及保护区即应标高风险，不能只看总净差异', async () => {
  const report = await fixture(['src/work.ts', 'src/services/provider.ts'])
  expect(report.topCandidates.length).toBe(0)
  expect(report.rejected[0]!.reason).toContain('触及保护区')
})

test('提交与本地改动重叠时不能因总净差异缺席而放行', async () => {
  const report = await fixture(['src/work.ts', 'src/dirty.ts'], ' M src/dirty.ts')
  expect(report.topCandidates.length).toBe(0)
  expect(report.rejected[0]!.reason).toContain('与本地改动重叠')
})

test('Git输出保留porcelain首行状态前缀，不吞掉本地文件路径首字母', () => {
  spawnSpy = spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: ' M src/dirty.ts\n', stderr: '' } as any)
  const result = sources.runGit('fixture-root', ['status', '--porcelain'])
  expect(result.code).toBe(0)
  expect(result.out).toBe(' M src/dirty.ts')
})
