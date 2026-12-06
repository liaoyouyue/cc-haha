import { useEffect, useMemo, useState } from 'react'
import { teamPlansApi } from '../../api/teamPlans'
import { Pause, Play, Radio } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useTeamStore } from '../../stores/teamStore'
import { isAntigravitySwarmPaused } from '../../lib/teamRunning'
import type {
  TeamWorkbenchSnapshot,
} from '../../types/team'
import { AgentTeamsCommunicationFeed } from './AgentTeamsCommunicationFeed'
import { AgentTeamsRuntimeControls } from './AgentTeamsRuntimeControls'
import {
  getMemberWorkState,
  getWorkbenchPhase,
  getWorkbenchTaskState,
  snapshotWithHistoricalMembers,
  type WorkbenchPhase,
  type WorkbenchTaskState,
} from './agentTeamsModel'

type TranslationFn = ReturnType<typeof useTranslation>

const REPLAY_SPEEDS = [0.5, 1, 2, 4] as const
const REPLAY_FALLBACK_FRAME_MS = 720

function timestamp(value: string | undefined): number | null {
  if (!value) return null
  const numeric = /^\d+$/.test(value) ? Number(value) : Number.NaN
  const parsed = Number.isFinite(numeric) ? numeric : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function formatDuration(valueMs: number): string {
  const seconds = Math.max(0, Math.round(valueMs / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  if (hours > 0) {
    return [hours, minutes, rest].map((part) => String(part).padStart(2, '0')).join(':')
  }
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

function formatClock(value: string | undefined): string {
  const time = timestamp(value)
  if (time === null) return '--:--:--'
  return new Date(time).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function replayFrameDelay(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  speed: number,
): number {
  const currentTime = timestamp(snapshots[selectedIndex]?.generatedAt)
  const nextTime = timestamp(snapshots[selectedIndex + 1]?.generatedAt)
  const sourceDelay = currentTime !== null && nextTime !== null && nextTime > currentTime
    ? nextTime - currentTime
    : REPLAY_FALLBACK_FRAME_MS
  return Math.max(16, sourceDelay / speed)
}

function phaseLabel(phase: WorkbenchPhase, t: TranslationFn): string {
  return t(`agentTeams.phase.${phase}` as TranslationKey)
}

function stateCounts(snapshot: TeamWorkbenchSnapshot) {
  const tasksById = new Map(snapshot.tasks.map((task) => [task.id, task]))
  const counts: Record<WorkbenchTaskState, number> = {
    blocked: 0,
    open: 0,
    running: 0,
    completed: 0,
  }
  for (const task of snapshot.tasks) counts[getWorkbenchTaskState(task, tasksById)] += 1
  return counts
}

function TimelineStat({ label, value, tone }: {
  label: string
  value: string | number
  tone?: 'info' | 'muted'
}) {
  return (
    <div className="min-w-[52px]">
      <div className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">{label}</div>
      <div
        className={[
          'whitespace-nowrap font-mono text-[14px] font-medium tabular-nums',
          tone === 'info'
            ? 'text-[var(--color-info)]'
            : tone === 'muted'
              ? 'text-[var(--color-text-tertiary)]'
              : 'text-[var(--color-text-primary)]',
        ].join(' ')}
      >
        {value}
      </div>
    </div>
  )
}

/**
 * The full Agent Teams surface. The snapshot stream is the only source of
 * truth for both live mode and replay; replay merely moves the cursor through
 * that same stream, so the canvas, counters, member history and communication
 * feed cannot drift into different stories.
 */
export function AgentTeamsWorkbench({ sessionId }: { sessionId: string }) {
  const t = useTranslation()
  const timeline = useTeamStore((state) => state.workbenchesBySession[sessionId])
  const historyIndex = useTeamStore(
    (state) => state.workbenchHistoryIndexBySession[sessionId] ?? null,
  )
  const setHistoryIndex = useTeamStore((state) => state.setWorkbenchHistoryIndex)
  const [replaySpeed, setReplaySpeed] = useState<(typeof REPLAY_SPEEDS)[number]>(1)
  const [playing, setPlaying] = useState(false)
  const [, setFeedFocusedTaskId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [planState, setPlanState] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)

  const snapshots = timeline?.snapshots ?? []
  const latestIndex = snapshots.length - 1
  const latestSnapshot = snapshots[latestIndex]
  const followingLive = historyIndex === null && !latestSnapshot?.deletedAt
  const selectedIndex = historyIndex === null
    ? latestIndex
    : Math.max(0, Math.min(latestIndex, historyIndex))
  const snapshot = useMemo(
    () => snapshotWithHistoricalMembers(snapshots, selectedIndex),
    [selectedIndex, snapshots],
  )
  useEffect(() => {
    if (!followingLive) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [followingLive])

  useEffect(() => {
    if (!playing) return
    if (latestIndex <= 0 || selectedIndex >= latestIndex) {
      setPlaying(false)
      return
    }
    const timer = window.setTimeout(() => {
      setHistoryIndex(sessionId, selectedIndex + 1)
    }, replayFrameDelay(snapshots, selectedIndex, replaySpeed))
    return () => window.clearTimeout(timer)
  }, [latestIndex, playing, replaySpeed, selectedIndex, sessionId, setHistoryIndex, snapshots])

  useEffect(() => {
    if (followingLive) setPlaying(false)
  }, [followingLive])

  const leadSessionId = snapshot?.team.leadSessionId ?? sessionId
  const hasSnapshot = Boolean(snapshot)
  useEffect(() => {
    if (!hasSnapshot || !followingLive) return
    let cancelled = false
    const load = () => {
      void teamPlansApi.get(leadSessionId)
        .then(({ plan }) => { if (!cancelled) setPlanState(plan?.state ?? null) })
        .catch(() => { if (!cancelled) setPlanState(null) })
    }
    load()
    const timer = window.setInterval(load, 5000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [hasSnapshot, followingLive, leadSessionId])

  if (!snapshot) {
    return (
      <section
        aria-label={t('agentTeams.title')}
        className="flex h-full min-h-0 items-center justify-center bg-[var(--color-surface)] p-8 text-sm text-[var(--color-text-tertiary)]"
      >
        {timeline?.error || t('agentTeams.loading')}
      </section>
    )
  }

  const rawPhase = getWorkbenchPhase(snapshot)
  const phase: WorkbenchPhase =
    isAntigravitySwarmPaused(snapshot) && (rawPhase === 'running' || rawPhase === 'forming')
      ? 'interrupted'
      : rawPhase
  const counts = stateCounts(snapshot)
  const startTime = timestamp(snapshot.team.createdAt) ?? timestamp(snapshots[0]?.generatedAt) ?? now
  const cursorTime = timestamp(snapshot.generatedAt) ?? startTime
  const endTime = timestamp(latestSnapshot?.deletedAt) ?? timestamp(latestSnapshot?.generatedAt) ?? now
  const elapsed = followingLive ? now - startTime : cursorTime - startTime
  const totalElapsed = Math.max(0, endTime - startTime)
  const workerMembers = snapshot.team.members.filter(
    (member) => member.agentId !== snapshot.team.leadAgentId,
  )
  const workingCount = workerMembers.filter((member) => (
    getMemberWorkState(member) === 'working'
  )).length
  const liveHint = phase === 'forming'
    ? t('agentTeams.live.formingHint')
    : workingCount > 0
      ? t('agentTeams.live.runningHint', { count: workingCount })
      : t('agentTeams.live.waitingHint')
  const timelineTickPositions = snapshots.map((entry, index) => {
    const at = timestamp(entry.generatedAt)
    const position = totalElapsed > 0 && at !== null
      ? ((at - startTime) / totalElapsed) * 100
      : latestIndex > 0
        ? (index / latestIndex) * 100
        : 0
    return Math.max(0, Math.min(100, position))
  })
  const timelineExtent = totalElapsed > 0 ? totalElapsed : Math.max(1, latestIndex)
  const timelineValue = totalElapsed > 0
    ? Math.max(0, Math.min(totalElapsed, cursorTime - startTime))
    : Math.max(0, selectedIndex)
  const timelinePosition = latestIndex <= 0
    ? 100
    : Math.max(0, Math.min(100, (timelineValue / timelineExtent) * 100))

  const stopTeam = async () => {
    if (stopping) return
    setStopping(true)
    try {
      const { plan } = await teamPlansApi.get(leadSessionId)
      if (plan) await teamPlansApi.act(plan, 'stop', crypto.randomUUID())
    } catch (error) {
      console.error('[AgentTeamsWorkbench] cannot stop the team', error)
    } finally {
      setStopping(false)
    }
  }
  const enterReplay = () => {
    setPlaying(false)
    setHistoryIndex(sessionId, Math.max(0, selectedIndex))
  }
  const returnToLive = () => {
    setPlaying(false)
    setHistoryIndex(sessionId, null)
  }
  const togglePlayback = () => {
    if (selectedIndex >= latestIndex) {
      setHistoryIndex(sessionId, 0)
      setPlaying(latestIndex > 0)
      return
    }
    setPlaying((current) => !current)
  }
  const seekTimeline = (value: number) => {
    setPlaying(false)
    if (totalElapsed <= 0) {
      setHistoryIndex(sessionId, Math.max(0, Math.min(latestIndex, Math.round(value))))
      return
    }
    const targetTime = startTime + value
    let targetIndex = 0
    snapshots.forEach((entry, index) => {
      const at = timestamp(entry.generatedAt)
      if (at !== null && at <= targetTime) targetIndex = index
    })
    setHistoryIndex(sessionId, targetIndex)
  }
  return (
    <section
      aria-label={t('agentTeams.title')}
      // Find-in-page scope for the message lists' controller (useTranscriptFind).
      data-agent-teams-workbench=""
      className="relative flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden bg-[var(--color-surface)] text-[var(--color-text-primary)]"
    >
      {/* A narrow pane wraps the controls onto a row of their own instead of
          scrolling the header sideways; the team block and counters stay on
          the first row. Nothing in a control wraps, only hint text truncates. */}
      <header className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 px-[18px] py-2.5">
          <div className="min-w-0 max-w-full">
            <div className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
              {t('agentTeams.name')} · {t('agentTeams.sharedTaskList')}
            </div>
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-2">
              <span
                className="min-w-0 max-w-full truncate text-[15px] font-semibold"
                title={snapshot.team.name}
              >
                {snapshot.team.name.startsWith('agy-swarm-') && snapshot.team.description
                  ? snapshot.team.description
                  : snapshot.team.name}
              </span>
              <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-surface-container)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-secondary)]">
                {t('agentTeams.experimental')}
              </span>
            </div>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-[18px] gap-y-2 border-l border-[var(--color-border)] pl-[18px]">
            <div className="min-w-[74px]">
              <div className="text-[11px] font-semibold text-[var(--color-text-tertiary)]">
                {t('agentTeams.stats.phase')}
              </div>
              <div className="whitespace-nowrap text-[14px] font-semibold">
                {phaseLabel(phase, t)}
              </div>
            </div>
            <TimelineStat
              label={t('agentTeams.stats.completed')}
              value={`${counts.completed}/${snapshot.tasks.length}`}
            />
            {snapshot.deletedAt ? (
              <TimelineStat label={t('agentTeams.task.unfinishedAtEnd')} value={snapshot.tasks.length - counts.completed} />
            ) : (
              <>
                <TimelineStat label={t('agentTeams.stats.running')} value={counts.running} tone="info" />
                <TimelineStat label={t('agentTeams.stats.available')} value={counts.open} />
                <TimelineStat label={t('agentTeams.stats.blocked')} value={counts.blocked} tone="muted" />
              </>
            )}
          </div>

          {followingLive ? (
            <div data-testid="agent-teams-live-controls" className="flex min-w-0 flex-[1_1_480px] items-center gap-3.5">
              <div className="flex shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--color-info-container)] px-2.5 py-1">
                <span className="agent-teams-live-dot h-1.5 w-1.5 rounded-full bg-[var(--color-info)]" aria-hidden="true" />
                <span className="whitespace-nowrap text-xs font-medium text-[var(--color-on-info-container)]">
                  {t('agentTeams.live.following')}
                </span>
              </div>
              <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-text-secondary)]">
                {liveHint}
              </span>
              <Button variant="secondary" size="sm" className="shrink-0 whitespace-nowrap" onClick={enterReplay}>
                {t('agentTeams.reviewHistory')}
              </Button>
              {planState === 'running' || planState === 'launching' ? (
                <Button
                  data-testid="agent-teams-stop-team"
                  variant="danger-outline"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  disabled={stopping}
                  onClick={() => void stopTeam()}
                >
                  {stopping ? t('agentTeams.stoppingTeam') : t('agentTeams.stopTeam')}
                </Button>
              ) : null}
              <div className="shrink-0 border-l border-[var(--color-border)] pl-3.5">
                <TimelineStat label={t('agentTeams.live.elapsed')} value={formatDuration(elapsed)} />
              </div>
              <div className="shrink-0 border-l border-[var(--color-border)] pl-3.5">
                <TimelineStat label={t('agentTeams.live.sessionClock')} value={formatClock(snapshot.generatedAt)} />
              </div>
            </div>
          ) : (
            <div data-testid="agent-teams-replay-controls" className="flex min-w-0 flex-[1_1_560px] flex-wrap items-center gap-x-3.5 gap-y-2">
              <Button
                variant="primary"
                size="base"
                className="w-[86px] shrink-0 whitespace-nowrap"
                icon={playing ? <Pause size={13} strokeWidth={1.75} aria-hidden="true" /> : <Play size={13} strokeWidth={1.75} aria-hidden="true" />}
                onClick={togglePlayback}
              >
                {playing
                  ? t('agentTeams.replay.pause')
                  : selectedIndex >= latestIndex
                    ? t('agentTeams.replay.replay')
                    : t('agentTeams.replay.play')}
              </Button>
              <div
                role="group"
                aria-label={t('agentTeams.replay.speed')}
                className="v6c-track flex shrink-0 items-center gap-0.5 rounded-[var(--radius-control)] p-[3px]"
              >
                {REPLAY_SPEEDS.map((speed) => {
                  const selected = replaySpeed === speed
                  return (
                    <button
                      key={speed}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setReplaySpeed(speed)}
                      className={[
                        'v6c-pressable h-6 shrink-0 whitespace-nowrap rounded-[var(--radius-sm)] px-2 font-mono text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                        selected
                          ? 'v6c-raised text-[var(--color-text-primary)]'
                          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]',
                      ].join(' ')}
                    >
                      {speed}×
                    </button>
                  )
                })}
              </div>
              <div className="min-w-[180px] flex-1">
                <div className="mb-1 flex justify-between gap-2 text-[11px] font-semibold text-[var(--color-text-tertiary)]">
                  <span className="min-w-0 truncate">{t('agentTeams.replay.timeline')}</span>
                  <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                    {formatDuration(cursorTime - startTime)} / {formatDuration(totalElapsed)}
                  </span>
                </div>
                <div className="relative h-[18px]">
                  <div className="absolute inset-x-0 top-2 h-1 rounded-full bg-[var(--color-surface-container-high)]" />
                  <div
                    data-testid="agent-teams-replay-progress"
                    className="absolute left-0 top-2 h-1 rounded-full bg-[var(--color-brand)]"
                    style={{ width: `${timelinePosition}%` }}
                  />
                  {timelineTickPositions.map((position, index) => (
                    <span
                      key={`${snapshots[index]?.version ?? index}-${index}`}
                      aria-hidden="true"
                      className="absolute top-[5px] h-[10px] w-px bg-[var(--color-text-tertiary)] opacity-30"
                      style={{ left: `${position}%` }}
                    />
                  ))}
                  <span
                    aria-hidden="true"
                    data-testid="agent-teams-replay-thumb"
                    className="absolute top-1 h-3 w-3 -translate-x-1/2 rounded-full border-[3px] border-[var(--color-brand)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-raised)]"
                    style={{ left: `${timelinePosition}%` }}
                  />
                  <input
                    type="range"
                    min={0}
                    max={timelineExtent}
                    step={1}
                    value={timelineValue}
                    aria-label={t('agentTeams.replay.timeline')}
                    onChange={event => seekTimeline(Number(event.target.value))}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                      event.preventDefault()
                      setPlaying(false)
                      setHistoryIndex(
                        sessionId,
                        Math.max(0, Math.min(latestIndex, selectedIndex + (event.key === 'ArrowRight' ? 1 : -1))),
                      )
                    }}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0 focus-visible:opacity-100 focus-visible:accent-[var(--color-brand)]"
                  />
                </div>
              </div>
              {!latestSnapshot?.deletedAt ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  icon={<Radio size={12} strokeWidth={1.75} aria-hidden="true" />}
                  onClick={returnToLive}
                >
                  {t('agentTeams.backToLive')}
                </Button>
              ) : null}
              <div className="shrink-0 border-l border-[var(--color-border)] pl-3.5">
                <TimelineStat label={t('agentTeams.live.sessionClock')} value={formatClock(snapshot.generatedAt)} />
              </div>
            </div>
          )}
        </div>
      </header>

      <AgentTeamsRuntimeControls team={snapshot.team} readOnly={!followingLive || timeline?.source === 'archive' || timeline?.source === 'transcript'} />

      <div className="relative flex min-h-0 flex-1">
        <div
          data-testid="agent-teams-communication-pane"
          className="relative h-full min-h-0 min-w-0 flex-1"
        >
          <AgentTeamsCommunicationFeed
            snapshot={snapshot}
            fill
            onFocusTask={setFeedFocusedTaskId}
          />
        </div>
      </div>
    </section>
  )
}
