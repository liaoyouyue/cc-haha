import { execa } from 'execa'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { runTask, logRun } from './engine.ts'
import { loadLedger } from './ledger.ts'
import { acquireLock } from './lock.ts'
import { assertStateWritable, stateRoot } from './paths.ts'
import { sha256File, sha256Text, writeJsonAtomic } from './fs.ts'
import { candidatesDir, registerCandidate } from './lib/gate.ts'
import { triageUpstream, type GitResult } from './upstream-triage.ts'

export type GitOptions = { timeoutMs?: number; signal?: AbortSignal }
export type UpstreamGit = (cwd: string, args: string[], options?: GitOptions) => Promise<GitResult>
export type UpstreamWatchOptions = GitOptions & { day: string; git?: UpstreamGit }

/** 不继承GIT_DIR、工作区、凭据或模型配置；每个子进程有超时和取消边界。 */
export async function runUpstreamGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const env: Record<string, string> = { GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of ['PATH', 'SYSTEMROOT', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    const entry = Object.entries(process.env).find(([key]) => key.toUpperCase() === name)
    if (entry?.[1]) env[name] = entry[1]
  }
  if (options.signal?.aborted) return { code: -1, out: '', err: 'git_cancelled' }
  let stopped = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    const subprocess = execa('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.fsmonitor=false',
      '-c', 'protocol.ext.allow=never', ...args], {
      cwd, env, extendEnv: false, windowsHide: true, stdin: 'ignore', reject: false,
      detached: process.platform !== 'win32', maxBuffer: 16 * 1024 * 1024, stripFinalNewline: false,
    })
    let termination: Promise<void> | undefined
    const stop = (reason: string) => {
      if (stopped) return
      stopped = reason
      termination = (async () => {
        try {
          // Git的HTTP子进程会继承管道；只杀主进程仍可能无限等待读取结束。
          if (subprocess.pid && process.platform === 'win32') {
            await execa('taskkill', ['/PID', String(subprocess.pid), '/T', '/F'], {
              env, extendEnv: false, windowsHide: true, stdin: 'ignore', reject: false, timeout: 5000,
            })
          } else if (subprocess.pid) process.kill(-subprocess.pid, 'SIGKILL')
        } catch {} finally {
          subprocess.kill('SIGKILL')
          subprocess.stdout?.destroy()
          subprocess.stderr?.destroy()
        }
      })()
    }
    abort = () => stop('git_cancelled')
    options.signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => stop('git_timeout'), options.timeoutMs ?? 120000)
    const result = await subprocess
    await termination
    return { code: stopped || result.failed ? result.exitCode || -1 : result.exitCode ?? -1, out: String(result.stdout ?? ''),
      err: stopped || String(result.stderr || (result.failed ? result.shortMessage : '') || '') }
  } catch (error: any) {
    return { code: -1, out: '', err: stopped || (options.signal?.aborted ? 'git_cancelled' : error?.message ?? String(error)) }
  } finally {
    clearTimeout(timer)
    if (abort) options.signal?.removeEventListener('abort', abort)
  }
}

function fullSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}
function remoteIdentity(url: string): string {
  if (isAbsolute(url)) {
    const path = realpathSync.native(resolve(url)).replace(/\\/g, '/')
    return process.platform === 'win32' ? path.toLowerCase() : path
  }
  const parsed = new URL(url)
  if (!['https:', 'http:', 'file:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('unsupported_remote_url')
  }
  return parsed.toString().replace(/\/$/, '').replace(/\.git$/, '')
}

/** 只把已完成且能验证完整研究证据的任务当作游标；旧统计快照不是分析游标。 */
function previousAnalysis(root: string, identity: string, branch: string): any | undefined {
  const task = loadLedger(root).tasks.filter(task => {
    const data = (task.output as any)?.data
    return task.status === 'completed' && data?.kind === 'upstream-research' && data.schemaVersion === 1 &&
      data.remote === identity && data.branch === branch
  }).at(-1)
  if (!task) return undefined
  const output = task.output as any
  const data = output.data
  try {
    if (!/^[0-9a-f-]{36}$/.test(data.reportId) || !fullSha(data.analysis.toSha) || !data.analysis.complete || !data.freshness.fresh) throw new Error()
    const file = join(stateRoot(), 'upstream-reports', data.reportId + '.json')
    if (sha256File(file) !== data.reportSha256) throw new Error()
    const report = JSON.parse(readFileSync(file, 'utf8'))
    if (!report.ok || report.data.remote !== identity || report.data.branch !== branch ||
      report.data.analysis.toSha !== data.analysis.toSha || !report.data.analysis.complete) throw new Error()
    return data
  } catch {
    throw new Error('cursor_evidence_invalid')
  }
}

export async function runUpstreamWatch(root: string, upstreamRef: string, options: UpstreamWatchOptions) {
  const execute = options.git ?? runUpstreamGit
  const git = (cwd: string, args: string[]) => execute(cwd, args, { timeoutMs: options.timeoutMs, signal: options.signal })
  const read = async (cwd: string, args: string[]) => {
    const result = await git(cwd, args)
    if (result.code !== 0) throw new Error('git_query_failed:' + args[0] + ':' + result.err)
    return result.out
  }
  // ponytail: 同一状态库串行监测；确有并行需要时再拆为远端级锁。
  const release = await acquireLock(root, 'upstream-' + process.pid, 5000, 'upstream-watch')
  try {
    return await runTask({
      root, title: 'cchh-upstream-watch', topic: 'upstream-watch', maxAttempts: 2,
      input: { source: 'upstream', upstreamRef, day: options.day },
      checks: [(output: any) => ({
        ok: output?.ok === true && output.data?.freshness?.fresh === true && output.data?.freshness?.stale === false &&
          output.data?.analysis?.complete === true && output.data?.analysis?.pendingCount === 0,
        reason: output?.detail ?? 'upstream_research_incomplete',
      })],
      run: async ({ priorExperiences }) => {
        const reportId = randomUUID()
        let phase = 'configuration'
        const data: Record<string, any> = { kind: 'upstream-research', schemaVersion: 1, reportId,
          createdAt: new Date().toISOString(), upstreamRef,
          freshness: { fresh: false, stale: true, latestConfirmed: false, fetchedAt: null, error: null },
          analysis: { complete: false, commitCount: 0, pendingCount: null }, commits: [],
          deepResearch: { status: 'not_run', analysisLevel: 'rules' },
          priorFindings: priorExperiences.map(item => item.summary.slice(0, 400)),
        }
        const persist = (ok: boolean, detail: string) => {
          assertStateWritable()
          const report = { ok, detail, data }
          const path = join(stateRoot(), 'upstream-reports', reportId + '.json')
          writeJsonAtomic(path, report)
          const digest = sha256File(path)
          logRun(root, { kind: 'upstream-research', reportId, reportSha256: digest, status: ok ? 'complete' : 'failed', at: data.createdAt })
          return { ok, detail, data: { ...data, reportSha256: digest } }
        }
        try {
          const slash = upstreamRef.indexOf('/')
          if (slash <= 0) throw new Error('upstream_remote_branch_required')
          const name = upstreamRef.slice(0, slash), branch = upstreamRef.slice(slash + 1)
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || !branch) throw new Error('invalid_upstream_ref')
          await read(root, ['check-ref-format', 'refs/heads/' + branch])
          const url = (await read(root, ['config', '--get', 'remote.' + name + '.url'])).trim()
          const identity = remoteIdentity(url)
          data.remote = identity
          data.branch = branch
          const head = (await read(root, ['rev-parse', 'HEAD'])).trim()
          if (!fullSha(head)) throw new Error('invalid_local_head')
          data.localHead = head
          phase = 'cursor'
          const previous = previousAnalysis(root, identity, branch)
          data.lastAnalyzedSha = previous?.analysis.toSha ?? null
          data.freshness.lastSuccessfulFetchAt = previous?.freshness.fetchedAt ?? null
          const cache = join(stateRoot(), 'upstream-cache', sha256Text(identity + '|' + branch).slice(0, 24))
          data.cache = cache
          mkdirSync(cache, { recursive: true })
          phase = 'fetch'
          if (!existsSync(join(cache, 'HEAD'))) await read(cache, ['init', '--bare', '.'])
          const fetchFlags = ['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head']
          await read(cache, [...fetchFlags, root, '+' + head + ':refs/autoevo/local-head'])
          await read(cache, [...fetchFlags, url, '+refs/heads/' + branch + ':refs/autoevo/upstream'])
          const tip = (await read(cache, ['rev-parse', '--verify', 'refs/autoevo/upstream^{commit}'])).trim()
          if (!fullSha(tip)) throw new Error('invalid_remote_sha')
          data.upstreamSha = tip
          data.freshness = { ...data.freshness, fresh: true, stale: false, latestConfirmed: true, fetchedAt: new Date().toISOString() }
          phase = 'analysis'
          if (previous) {
            const ancestor = await git(cache, ['merge-base', '--is-ancestor', previous.analysis.toSha, tip])
            if (ancestor.code !== 0) throw new Error(ancestor.code === 1 ? 'remote_history_rewritten' : 'cursor_history_missing')
          }
          const oldStat = loadLedger(root).tasks.filter(task => task.status === 'completed' && task.title === 'cchh-upstream-watch' &&
            fullSha((task.output as any)?.data?.upstreamSha)).at(-1)
          const observed = previous?.analysis.toSha ?? (oldStat?.output as any)?.data?.upstreamSha ?? null
          data.lastObservedSha = observed
          data.incrementalCommitCount = null
          if (observed) {
            const ancestor = await git(cache, ['merge-base', '--is-ancestor', observed, tip])
            if (ancestor.code === 0) data.incrementalCommitCount = Number((await read(cache, ['rev-list', '--count', observed + '..' + tip])).trim())
            else data.legacyObservationNotComparable = true
          }
          const from = previous?.analysis.toSha ?? head
          const range = ['rev-list', '--reverse', tip, '^' + head, ...(previous ? ['^' + from] : [])]
          const commits = (await read(cache, range)).trim().split(/\r?\n/).filter(Boolean)
          if (!commits.every(fullSha)) throw new Error('invalid_commit_sha')
          data.analysis = { fromSha: from, toSha: tip, complete: false, commitCount: commits.length, pendingCount: commits.length }
          const triage = await triageUpstream(root, tip, { git, objectRoot: cache, localHead: head, commitShas: commits })
          if (!triage.coverage.complete || triage.coverage.analyzed !== commits.length) throw new Error('incomplete_commit_coverage')
          data.triage = triage
          data.behind = triage.behind
          data.ahead = triage.ahead
          data.changedFileCount = triage.totalFiles
          phase = 'candidates'
          const known = new Map<string, string[]>()
          const add = (commit: string, id: string) => known.set(commit, [...(known.get(commit) ?? []), id])
          if (existsSync(candidatesDir())) for (const file of readdirSync(candidatesDir()).filter(file => file.endsWith('.json'))) {
            const candidate = JSON.parse(readFileSync(join(candidatesDir(), file), 'utf8'))
            if (sha256Text(candidate.payload) !== candidate.sha256) throw new Error('candidate_payload_corrupt')
            let payload: any
            try { payload = JSON.parse(candidate.payload) } catch { continue }
            if (payload.kind === 'upstream-rule-candidate' && payload.remote === identity && fullSha(payload.sha)) add(payload.sha, candidate.candidate_id)
            if (Array.isArray(payload.topCandidates)) for (const item of payload.topCandidates) {
              if (typeof item.sha !== 'string' || !/^[0-9a-f]{7,40}$/.test(item.sha)) throw new Error('invalid_legacy_candidate_sha')
              const full = fullSha(item.sha) ? item.sha : (await read(cache, ['rev-parse', '--verify', item.sha + '^{commit}'])).trim()
              if (!fullSha(full)) throw new Error('invalid_legacy_candidate_sha')
              add(full, candidate.candidate_id)
            }
          }
          data.commits = []
          for (const review of triage.commits) {
            const ids = known.get(review.sha) ?? []
            let candidateStatus = ids.length ? 'existing' : 'not_selected'
            if (review.decision === 'shortlist' && ids.length === 0) {
              const payload = JSON.stringify({ kind: 'upstream-rule-candidate', schemaVersion: 1, remote: identity,
                sha: review.sha, subject: review.subject, files: review.files, risk: review.risk, reasons: review.reasons })
              const candidate = registerCandidate({ candidate_id: 'upstream:' + sha256Text(identity).slice(0, 16) + ':' + review.sha,
                sha256: sha256Text(payload), repo_version: head, deploy_relative_path: 'reports/upstream-' + review.sha + '.json', payload })
              ids.push(candidate.candidate_id)
              candidateStatus = 'created'
            }
            data.commits.push({ ...review, knownCandidateIds: ids, candidateStatus })
          }
          data.analysis.complete = true
          data.analysis.pendingCount = 0
          data.coverageComplete = true
          phase = 'persist'
          return persist(true, `P1 upstream ${tip.slice(0, 10)}: analyzed=${commits.length} candidates=${data.commits.filter((c: any) => c.candidateStatus === 'created').length} analysis=rules`)
        } catch (error: any) {
          const message = error?.message ?? String(error)
          data.analysis.complete = false
          data.coverageComplete = false
          data.error = { phase, message }
          if (!data.freshness.fresh) data.freshness.error = message
          const detail = `${data.freshness.stale ? 'data_stale ' : ''}${phase}: ${message} report=${reportId}`
          try { return persist(false, detail) }
          catch { return { ok: false, detail: detail + ' report_persistence_failed', data } }
        }
      },
    })
  } finally {
    release()
  }
}
