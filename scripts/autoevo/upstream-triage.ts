import { runGit } from './sources.ts'

export type RiskLevel = 'high' | 'medium' | 'low'
export type GitResult = { code: number; out: string; err: string }
export type TriageGitRunner = (cwd: string, args: string[]) => Promise<GitResult>
export type ChangedFile = {
  status: string; file: string; area: string; protected: boolean; protectedReason?: string
  localTouched: boolean; linesChanged: number; hasTests: boolean
}
export type CommitReview = {
  sha: string; subject: string; kind: string; files: string[]; risk: RiskLevel; reasons: string[]
  protectedMatches: Array<{ file: string; reason: string }>; localConflicts: string[]
  testFilesPresent: boolean; testsExecuted: false; decision: 'shortlist' | 'rejected'
}
export type TriageReport = {
  upstreamSha: string; behind: number; ahead: number; totalFiles: number
  byArea: Record<string, number>; byRisk: Record<RiskLevel, number>
  protectedFiles: string[]; localConflicts: string[]
  topCandidates: Array<{ sha: string; subject: string; kind: string; risk: RiskLevel; reasons: string }>
  rejected: Array<{ sha: string; subject: string; risk: RiskLevel; reason: string }>
  commits: CommitReview[]
  coverage: { requested: number; analyzed: number; complete: boolean }
}
export type TriageOptions = {
  git?: TriageGitRunner
  objectRoot?: string
  localHead?: string
  commitShas?: string[]
}

// 保留原保护规则；Android FileProvider也继续拦截，只把命中文件如实交给人工复核。
const PROTECTED: Array<{ re: RegExp; reason: string }> = [
  { re: /(^|\/)provider|Provider/i, reason: 'Provider 定制区' },
  { re: /(^|\/)effort/i, reason: '推理强度解锁区' },
  { re: /token.?intelligence|tokenUsage/i, reason: 'Token Intelligence 区' },
  { re: /visual.?guard|real.?eye/i, reason: '真实之眼区' },
  { re: /agentTeams|(^|\/)swarm/i, reason: 'Teams 区' },
  { re: /darwin|macos/i, reason: 'macOS 执行器区' },
  { re: /computerUse|computer-use/i, reason: '原生执行器区' },
]
function protectedReason(file: string): string | undefined {
  return PROTECTED.find(rule => rule.re.test(file))?.reason
}
function areaOf(file: string): string {
  for (const area of ['desktop', 'mobile', 'adapters', 'scripts', 'native']) if (file.startsWith(area + '/')) return area
  if (file.startsWith('src/')) return 'server'
  if (file.startsWith('docs/') || file.startsWith('site/')) return 'docs'
  if (file.startsWith('.github/')) return 'ci'
  if (file.startsWith('release-notes/')) return 'release'
  return 'root'
}
function paths(output: string): string[] {
  return output.split(output.includes('\0') ? '\0' : /\r?\n/).filter(Boolean)
}

export async function localModifiedFiles(repoRoot: string, git: TriageGitRunner = async (cwd, args) => runGit(cwd, args)): Promise<string[]> {
  const result = await git(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (result.code !== 0) throw new Error('git_query_failed:status:' + result.err)
  const entries = paths(result.out)
  const files: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    files.push(entry.slice(3))
    if (entry.slice(0, 2).match(/[RC]/) && result.out.includes('\0')) files.push(entries[++i]!)
  }
  return files.filter(Boolean)
}

export async function triageUpstream(repoRoot: string, upstreamSha: string, options: TriageOptions = {}): Promise<TriageReport> {
  const git = options.git ?? (async (cwd: string, args: string[]) => runGit(cwd, args))
  const objects = options.objectRoot ?? repoRoot
  const read = async (root: string, args: string[]) => {
    const result = await git(root, args)
    if (result.code !== 0) throw new Error('git_query_failed:' + args[0] + ':' + result.err)
    return result.out
  }
  const head = options.localHead ?? (await read(repoRoot, ['rev-parse', 'HEAD'])).trim()
  const sha = (await read(objects, ['rev-parse', '--verify', upstreamSha])).trim()
  const base = (await read(objects, ['merge-base', head, sha])).trim()
  const nameStatus = await read(objects, ['diff', '--name-status', '--no-renames', '-z', base, sha])
  const numstat = await read(objects, ['diff', '--numstat', '--no-renames', '-z', base, sha])
  const log = await read(objects, ['log', '--format=%H%x1f%s', head + '..' + sha])
  const behind = Number((await read(objects, ['rev-list', '--count', head + '..' + sha])).trim())
  const ahead = Number((await read(objects, ['rev-list', '--count', sha + '..' + head])).trim())
  if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead)) throw new Error('git_query_failed:invalid_counts')

  const local = new Set([
    ...await localModifiedFiles(repoRoot, git),
    ...paths(await read(objects, ['diff', '--name-only', '--no-renames', '-z', base, head])),
  ])
  const lines = new Map<string, number>()
  for (const entry of paths(numstat)) {
    const first = entry.indexOf('\t'), second = entry.indexOf('\t', first + 1)
    if (first >= 0 && second >= 0) lines.set(entry.slice(second + 1), (Number(entry.slice(0, first)) || 0) + (Number(entry.slice(first + 1, second)) || 0))
  }
  const filePairs: Array<[string, string]> = []
  if (nameStatus.includes('\0')) {
    const entries = paths(nameStatus)
    for (let i = 0; i < entries.length; i += 2) {
      if (entries[i + 1] === undefined) throw new Error('git_query_failed:invalid_name_status')
      filePairs.push([entries[i]!, entries[i + 1]!])
    }
  } else {
    for (const entry of paths(nameStatus)) {
      const split = entry.indexOf('\t')
      filePairs.push([entry.slice(0, split), entry.slice(split + 1)])
    }
  }
  const files: ChangedFile[] = filePairs.map(([status, file]) => ({
    status, file, area: areaOf(file), protected: Boolean(protectedReason(file)), protectedReason: protectedReason(file),
    localTouched: local.has(file), linesChanged: lines.get(file) ?? 0, hasTests: /\.(test|spec)\.[jt]sx?$/.test(file),
  }))
  const byArea: Record<string, number> = {}
  const byRisk: Record<RiskLevel, number> = { high: 0, medium: 0, low: 0 }
  for (const file of files) {
    byArea[file.area] = (byArea[file.area] ?? 0) + 1
    byRisk[file.protected || file.localTouched ? 'high' : file.linesChanged > 120 ? 'medium' : 'low']++
  }
  const available = new Map(paths(log).map(entry => {
    const split = entry.indexOf('\u001f')
    if (split < 0) throw new Error('git_query_failed:invalid_commit_log')
    return [entry.slice(0, split), entry.slice(split + 1)]
  }))
  const requested = options.commitShas ?? [...available.keys()]
  if (new Set(requested).size !== requested.length || requested.some(commit => !available.has(commit))) {
    throw new Error('git_query_failed:incomplete_commit_coverage')
  }
  const commits: CommitReview[] = []
  const topCandidates: TriageReport['topCandidates'] = []
  const rejected: TriageReport['rejected'] = []
  for (const commitSha of requested) {
    const subject = available.get(commitSha)!
    const kind = /^feat/i.test(subject) ? 'feat' : /^fix/i.test(subject) ? 'fix' : /^docs/i.test(subject) ? 'docs'
      : /^chore/i.test(subject) ? 'chore' : /^test/i.test(subject) ? 'test' : 'other'
    const commitFiles = [...new Set(paths(await read(objects, ['diff-tree', '--root', '--no-commit-id', '--name-only', '--no-renames', '-r', '-m', '-z', commitSha])))]
    const protectedMatches = commitFiles.flatMap(file => {
      const reason = protectedReason(file)
      return reason ? [{ file, reason }] : []
    })
    const localConflicts = commitFiles.filter(file => local.has(file))
    const reasons: string[] = []
    let risk: RiskLevel = 'low'
    if (kind === 'fix') { reasons.push('修复类'); risk = 'medium' }
    if (kind === 'feat') { reasons.push('功能类'); risk = 'medium' }
    if (kind === 'docs' || kind === 'chore') reasons.push('低价值')
    if (protectedMatches.length) { risk = 'high'; reasons.push('触及保护区: ' + [...new Set(protectedMatches.map(item => item.reason))].join(',')) }
    if (localConflicts.length) { risk = 'high'; reasons.push('与本地改动重叠: ' + localConflicts.join(',')) }
    const testFilesPresent = commitFiles.some(file => /\.(test|spec)\.[jt]sx?$/.test(file))
    if (testFilesPresent) reasons.push('自带测试')
    else if (kind === 'fix') reasons.push('缺测试')
    const decision = risk === 'high' || kind === 'docs' || kind === 'chore' ? 'rejected' : 'shortlist'
    commits.push({ sha: commitSha, subject, kind, files: commitFiles, risk, reasons, protectedMatches,
      localConflicts, testFilesPresent, testsExecuted: false, decision })
    if (decision === 'rejected') rejected.push({ sha: commitSha, subject, risk, reason: reasons.join('; ') })
    else topCandidates.push({ sha: commitSha, subject, kind, risk, reasons: reasons.join('; ') })
  }
  topCandidates.sort((a, b) => rank(a) - rank(b))
  return { upstreamSha: sha, behind, ahead, totalFiles: files.length, byArea, byRisk,
    protectedFiles: files.filter(file => file.protected).map(file => file.file),
    localConflicts: files.filter(file => file.localTouched).map(file => file.file), topCandidates, rejected, commits,
    coverage: { requested: requested.length, analyzed: commits.length, complete: commits.length === requested.length } }
}
function rank(candidate: TriageReport['topCandidates'][number]): number {
  const kind = candidate.kind === 'fix' ? 0 : candidate.kind === 'feat' ? 1 : candidate.kind === 'test' ? 2 : 3
  return kind * 100 + (candidate.risk === 'low' ? 0 : 10) + (candidate.reasons.includes('自带测试') ? 0 : 1)
}
