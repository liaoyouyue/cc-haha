import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowRight, ArrowUp, Megaphone, MessageSquare, Pin, PinOff, Settings2, SquareArrowOutUpRight } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { teamsApi } from '@/api/teams'
import { ApiError } from '@/api/client'
import { useTeamStore } from '@/stores/teamStore'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'
import { useTranslation, type TranslationKey } from '../../i18n'
import type { TeamMember, TeamWorkbenchMessage, TeamWorkbenchSnapshot } from '../../types/team'
import { teamRoleLabel } from '../../../../src/shared/teamRoleLabels'
import { AgentTeamsRevealMore } from './AgentTeamsRevealMore'
import { MEMBER_AVATARS, memberAccentColor } from './agentTeamsAvatars'
import { useProgressiveReveal } from './useProgressiveReveal'
import { useTranscriptFind } from './useTranscriptFind'
import {
  formatWorkbenchMessageTime,
  getMemberAvatarKey,
  highlightMentions,
  parseWorkbenchMessageBody,
  resolveTeamMemberIdentity,
  type MemberAvatarKey,
  type WorkbenchMessageBody,
} from './agentTeamsModel'

type TranslationFn = ReturnType<typeof useTranslation>
type FeedCategory = 'assignment' | 'peer' | 'report' | 'system'
type FeedFilter = 'all' | FeedCategory

/** The synthetic @all candidate in the mention picker; not a real member. */
const ALL_MENTION = { agentId: '__all__', name: '全体', role: '' } as const
type MentionCandidate = TeamMember | typeof ALL_MENTION
function isAllMention(candidate: MentionCandidate): candidate is typeof ALL_MENTION {
  return candidate.agentId === ALL_MENTION.agentId
}

/** Beyond this the body collapses behind a "show more" toggle. */
const COLLAPSED_BODY_CHARS = 260
/** Avatars stacked in the chat head before the rest are implied. */
const MAX_STACKED_HEADER_AVATARS = 6

type ParsedMessageRow = {
  message: TeamWorkbenchMessage
  body: WorkbenchMessageBody
  category: FeedCategory
}

type VisibleFeedRow = ParsedMessageRow & { repeats: number }

type MessageParticipant = {
  /** A member actually on the team roster, or null for synthetic identities. */
  member: TeamMember | null
  avatarKey: MemberAvatarKey
  accent: string
}

function resolveParticipant(
  value: string,
  snapshot: TeamWorkbenchSnapshot,
  fallbackIndex: number,
): MessageParticipant {
  const { member, isLead } = resolveTeamMemberIdentity(snapshot.team, value)
  // resolveTeamMemberIdentity synthesizes a placeholder for unknown names; only
  // a member actually on the roster gets an "open session" button.
  const rostered = snapshot.team.members.some(
    (candidate) => candidate.agentId === member.agentId,
  )

  return {
    member: rostered ? member : null,
    avatarKey: getMemberAvatarKey(member, isLead),
    accent: memberAccentColor(member.color, fallbackIndex),
  }
}

function isLeadIdentity(value: string, snapshot: TeamWorkbenchSnapshot): boolean {
  if (!value || value === '*') return false
  return resolveTeamMemberIdentity(snapshot.team, value).isLead
}

/**
 * CLI transport kinds describe how an envelope moved, not what the team was
 * doing. Derive the v2 communication groups from parsed protocol bodies and
 * the actual route while accepting both bare names and `name@team` ids.
 */
function classifyMessage(
  message: TeamWorkbenchMessage,
  body: WorkbenchMessageBody,
  snapshot: TeamWorkbenchSnapshot,
): FeedCategory {
  if (body.kind === 'assignment') return body.selfClaim ? 'system' : 'assignment'
  if (body.kind === 'lifecycle') return 'system'
  if (message.protocolType || message.kind === 'system') return 'system'

  const senderIsLead = isLeadIdentity(message.from, snapshot)
  if (message.kind === 'broadcast') return senderIsLead ? 'assignment' : 'report'

  const recipients = Array.from(new Set([message.to, ...message.recipients])).filter(Boolean)
  const targetsLead = recipients.some((recipient) => isLeadIdentity(recipient, snapshot))
  const targetsMember = recipients.some((recipient) => !isLeadIdentity(recipient, snapshot))

  if (senderIsLead && targetsMember) return 'assignment'
  if (!senderIsLead && targetsLead) return 'report'
  if (message.kind === 'direct') return 'peer'
  return 'system'
}

function transportIcon(kind: TeamWorkbenchMessage['kind']): LucideIcon {
  if (kind === 'broadcast') return Megaphone
  if (kind === 'direct') return MessageSquare
  return Settings2
}

function categoryLabel(category: FeedCategory, t: TranslationFn): string {
  if (category === 'assignment') return t('agentTeams.communication.assignment')
  if (category === 'peer') return t('agentTeams.communication.peer')
  if (category === 'report') return t('agentTeams.communication.report')
  return t('agentTeams.communication.system')
}

function categoryTagClass(category: FeedCategory): string {
  if (category === 'assignment') {
    return 'border-transparent bg-[var(--color-info-container)] text-[var(--color-on-info-container)]'
  }
  if (category === 'peer') {
    return 'border-[var(--color-memory-border)] bg-[var(--color-tertiary-container)] text-[var(--color-tertiary)]'
  }
  if (category === 'system') {
    return 'border-transparent bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]'
  }
  return 'border-[var(--color-outline)] bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]'
}

function categoryAccent(category: FeedCategory): string {
  if (category === 'assignment') return 'var(--color-info)'
  if (category === 'peer') return 'var(--color-tertiary)'
  if (category === 'system') return 'var(--color-text-tertiary)'
  return 'var(--color-text-secondary)'
}

function lifecycleNarration(
  body: Extract<WorkbenchMessageBody, { kind: 'lifecycle' }>,
  t: TranslationFn,
): string {
  const narration = t(`agentTeams.communication.lifecycle.${body.type}` as TranslationKey)
  return body.detail ? `${narration} · ${body.detail}` : narration
}

/** Picking work up and being handed it are different events, so they read differently. */
function assignmentNarration(
  body: Extract<WorkbenchMessageBody, { kind: 'assignment' }>,
  message: TeamWorkbenchMessage,
  t: TranslationFn,
): string {
  const taskId = body.taskId ?? message.taskId
  return t(
    body.selfClaim
      ? 'agentTeams.communication.taskClaimed'
      : 'agentTeams.communication.taskAssignment',
    {
      task: taskId ? `#${taskId}` : '',
      subject: body.subject ?? '',
      name: body.selfClaim ? message.from : (message.recipients[0] ?? message.to),
    },
  )
}

function readableSystemText(
  body: Extract<WorkbenchMessageBody, { kind: 'text' }>,
  t: TranslationFn,
): string {
  const text = body.text.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return text
  return t('agentTeams.communication.system')
}

function rowDisplayText(
  message: TeamWorkbenchMessage,
  body: WorkbenchMessageBody,
  category: FeedCategory,
  t: TranslationFn,
): string {
  if (body.kind === 'lifecycle') return lifecycleNarration(body, t)
  if (body.kind === 'assignment') return assignmentNarration(body, message, t)
  return category === 'system' ? readableSystemText(body, t) : body.text
}

/** Protocol notices and system text get a single line; authored messages get a card. */
function isCompactRow(body: WorkbenchMessageBody, category: FeedCategory): boolean {
  return body.kind !== 'text' || category === 'system'
}

/** What a row shows, in on-screen order, for find-in-page over unmounted rows. */
function feedRowFindText({ message, body, category }: VisibleFeedRow, t: TranslationFn): string {
  const text = rowDisplayText(message, body, category, t)
  const task = message.taskId ? `#${message.taskId}` : ''
  const time = formatWorkbenchMessageTime(message.timestamp)
  if (isCompactRow(body, category)) return [categoryLabel(category, t), text, task, time].join('\n')
  const recipient = message.kind === 'broadcast' ? t('agentTeams.communication.everyone') : message.to
  return [categoryLabel(category, t), task, time, message.from, recipient, text].join('\n')
}

/**
 * Pachat-style time separators: a message that landed more than 5 minutes
 * after the one above it (older, in this newest-first list) starts a new
 * time group. The row carries the boundary so the render can draw the
 * divider; a 5-minute gap between turns is a conversation beat.
 */
const TIME_GROUP_GAP_MS = 5 * 60 * 1000

function messageTimeMs(timestamp: string): number {
  const ms = Date.parse(timestamp)
  return Number.isNaN(ms) ? 0 : ms
}

/** The time-group boundary label, or null when the row continues its group. */
function timeGroupLabel(previous: TeamWorkbenchMessage | undefined, current: TeamWorkbenchMessage): string | null {
  if (!previous) return null
  // The list renders newest-first, so a row is older than the one above it;
  // a gap older than 5 minutes means a new (earlier) conversation beat.
  const gap = messageTimeMs(previous.timestamp) - messageTimeMs(current.timestamp)
  if (gap <= TIME_GROUP_GAP_MS) return null
  return formatWorkbenchMessageTime(current.timestamp)
}

export function AgentTeamsCommunicationFeed({
  snapshot,
  fill = false,
  onFocusTask,
  onBackToChat,
}: {
  snapshot: TeamWorkbenchSnapshot
  /** Full-height layouts let the feed own its column instead of a fixed strip. */
  fill?: boolean
  /** Lights up the task a row is about on the map, reusing its focus channel. */
  onFocusTask?: (taskId: string | null) => void
  /** Full-mode only: returns the pane to the normal assistant chat (回到对话). */
  onBackToChat?: () => void
}) {
  const t = useTranslation()
  const [filter, setFilter] = useState<FeedFilter>('all')
  const [pinError, setPinError] = useState<string | null>(null)
  // The user is the one human in the group; every roster entry is an agent.
  const agentCount = snapshot.team.members.length

  const rows = useMemo(() => snapshot.messages
    .map((message): ParsedMessageRow => {
      const body = parseWorkbenchMessageBody(message)
      return {
        message,
        body,
        category: classifyMessage(message, body, snapshot),
      }
    })
    .reverse(), [snapshot])
  const categoryCounts = useMemo(() => rows.reduce<Record<FeedCategory, number>>(
    (counts, row) => {
      counts[row.category] += 1
      return counts
    },
    { assignment: 0, peer: 0, report: 0, system: 0 },
  ), [rows])
  const filters: Array<{ key: FeedFilter; label: string; count: number }> = [
    { key: 'all', label: t('agentTeams.communication.all'), count: rows.length },
    { key: 'assignment', label: categoryLabel('assignment', t), count: categoryCounts.assignment },
    { key: 'peer', label: categoryLabel('peer', t), count: categoryCounts.peer },
    { key: 'report', label: categoryLabel('report', t), count: categoryCounts.report },
    { key: 'system', label: categoryLabel('system', t), count: categoryCounts.system },
  ]
  const filteredRows = useMemo(
    () => (filter === 'all' ? rows : rows.filter(({ category }) => category === filter)),
    [filter, rows],
  )

  // A teammate waiting for work repeats the same idle notice every few seconds.
  // Keep the newest signal and fold adjacent duplicates into its repeat count.
  const visibleRows = useMemo(() => {
    const collapsed: VisibleFeedRow[] = []
    for (const row of filteredRows) {
      const previous = collapsed[collapsed.length - 1]
      if (
        previous &&
        previous.body.kind === 'lifecycle' &&
        row.body.kind === 'lifecycle' &&
        previous.body.type === row.body.type &&
        previous.message.from === row.message.from
      ) {
        previous.repeats += 1
        continue
      }
      collapsed.push({ ...row, repeats: 1 })
    }
    return collapsed
  }, [filteredRows])
  const pinnedIds = useMemo(() => new Set(snapshot.pinnedMessageIds ?? []), [snapshot.pinnedMessageIds])
  const pinnedRows = useMemo(() => rows.filter(row => pinnedIds.has(row.message.id)), [pinnedIds, rows])
  const togglePin = useCallback((messageId: string, pinned: boolean) => {
    setPinError(null)
    teamsApi.setGroupMessagePinned(snapshot.team.name, messageId, pinned, snapshot.team.incarnationId ?? '')
      .then(() => useTeamStore.getState().fetchWorkbench(snapshot.team.name))
      .catch(() => setPinError(t('agentTeams.communication.pinFailed')))
  }, [snapshot.team.incarnationId, snapshot.team.name, t])
  // 清屏 bumps the reveal's reset key, which restarts it at the newest page —
  // a local view reset; the message history itself is untouched.
  const [clearKey, setClearKey] = useState(0)
  const reveal = useProgressiveReveal(visibleRows.length, `${filter}:${clearKey}`)
  const clearFeed = useCallback(() => {
    setClearKey((current) => current + 1)
    reveal.scrollRootRef.current?.scrollTo({ top: 0 })
  }, [reveal.scrollRootRef])
  const mountedRows = visibleRows.slice(0, reveal.limit)
  useTranscriptFind({
    rows: visibleRows,
    rowKey: (row) => row.message.id,
    rowText: (row) => feedRowFindText(row, t),
    revealThrough: reveal.revealThrough,
    anchorRef: reveal.scrollRootRef,
  })

  return (
    <section
      data-testid="agent-teams-communication"
      className={[
        'flex min-h-0 flex-col border-[var(--color-border)] bg-[var(--color-surface)]',
        fill
          ? 'h-full w-full min-w-0'
          : 'h-[240px] shrink-0 border-t',
      ].join(' ')}
    >
      <div className={fill ? 'shrink-0 border-b border-[var(--color-border)] px-6 pb-1.5 pt-3' : 'shrink-0 border-b border-[var(--color-border)] px-3.5 py-3'}>
        {/* Pachat-style chat head: group name + member summary + stacked avatars. */}
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-2">
              <h3 className="truncate text-[15px] font-semibold tracking-[-0.2px]">
                {fill
                  ? (snapshot.team.description || snapshot.team.name)
                  : t('agentTeams.communication.title')}
              </h3>
              <span
                data-testid="agent-teams-message-count"
                className="font-mono text-[12px] tabular-nums text-[var(--color-text-tertiary)]"
              >
                {t('agentTeams.communication.count', { count: rows.length })}
              </span>
            </div>
            <p
              data-testid="agent-teams-group-summary"
              className="mt-0.5 truncate text-[12px] text-[var(--color-text-tertiary)]"
            >
              {t('agentTeams.communication.groupSummary', {
                agents: agentCount,
                humans: 1,
              })}
            </p>
          </div>
          <div className="flex shrink-0 items-center" aria-hidden="true">
            {snapshot.team.members.slice(0, MAX_STACKED_HEADER_AVATARS).map((member, index) => (
              <img
                key={member.agentId}
                src={MEMBER_AVATARS[getMemberAvatarKey(member, member.agentId === snapshot.team.leadAgentId)]}
                alt=""
                draggable={false}
                className="h-[30px] w-[30px] select-none rounded-full object-contain ring-[2.5px] ring-[var(--color-surface)]"
                style={{ marginLeft: index === 0 ? 0 : -7, zIndex: MAX_STACKED_HEADER_AVATARS - index }}
              />
            ))}
          </div>
          {onBackToChat ? (
            <button
              type="button"
              data-testid="main-page-team-chat-close"
              onClick={onBackToChat}
              className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 text-[11px] text-[var(--color-text-tertiary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]"
            >
              {t('agentTeams.communication.backToChat')}
            </button>
          ) : null}
        </div>

        <div
          role="group"
          aria-label={t('agentTeams.communication.title')}
          className="mt-2.5 flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {filters.map((option) => {
            const selected = filter === option.key
            return (
              <button
                key={option.key}
                type="button"
                data-testid={`agent-teams-filter-${option.key}`}
                data-count={option.count}
                aria-pressed={selected}
                onClick={() => setFilter(option.key)}
                className={[
                  'v6c-pressable inline-flex shrink-0 items-center rounded-[var(--radius-control)] border px-2.5 py-1 text-[11px] font-semibold outline-none transition-[transform,background-color,border-color,color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]',
                  selected
                    ? 'v6c-raised border-[var(--color-outline)] text-[var(--color-text-primary)]'
                    : 'border-[var(--color-border)] bg-transparent text-[var(--color-text-secondary)] hover:border-[var(--color-outline)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]',
                ].join(' ')}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      </div>

      {pinError ? (
        <p role="alert" className="px-3.5 pt-1 text-[11px] text-[var(--color-error)]">
          {pinError}
        </p>
      ) : null}
      {pinnedRows.length > 0 ? (
        <div data-testid="agent-teams-pinned-strip" className="border-b border-[var(--color-border)] px-3.5 py-2">
          <div className="mb-1 text-[11px] font-semibold text-[var(--color-text-secondary)]">
            {t('agentTeams.communication.pinnedTitle')}
          </div>
          <ul className="flex flex-col gap-1">
            {pinnedRows.map(({ message }) => (
              <li key={message.id} className="flex min-w-0 items-center gap-2 text-xs">
                <span className="shrink-0 font-semibold text-[var(--color-text-secondary)]">{localizedParticipantName(message.from, snapshot)}</span>
                <span className="min-w-0 flex-1 truncate text-[var(--color-text-tertiary)]">
                  {message.text.replace(/\s+/g, ' ').trim().slice(0, 80)}
                </span>
                <button
                  type="button"
                  aria-label={t('agentTeams.communication.unpin')}
                  onClick={() => togglePin(message.id, false)}
                  className="shrink-0 rounded-[var(--radius-sm)] p-0.5 text-[var(--color-text-tertiary)] outline-none hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
                >
                  <PinOff size={12} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div ref={reveal.scrollRootRef} className="scrollbar-autohide min-h-0 flex-1 overflow-y-auto">
        {visibleRows.length === 0 ? (
          <div className="flex min-h-28 items-center justify-center px-6 text-center text-[11px] leading-5 text-[var(--color-text-tertiary)]">
            {t('agentTeams.communication.empty')}
          </div>
        ) : (
          <div data-find-transcript="" className="divide-y divide-[var(--color-border)]">
            {mountedRows.map(({ message, body, category, repeats }, index) => {
              // Newest-first: the row "before" this one on screen is index-1.
              const groupLabel = timeGroupLabel(mountedRows[index - 1]?.message, message)
              return (
                <FeedRow
                  key={message.id}
                  message={message}
                  body={body}
                  category={category}
                  repeats={repeats}
                  isLatest={index === 0}
                  timeGroupLabel={groupLabel}
                  snapshot={snapshot}
                  onFocusTask={onFocusTask}
                  pinned={pinnedIds.has(message.id)}
                  onTogglePin={togglePin}
                  t={t}
                />
              )
            })}
          </div>
        )}
        <AgentTeamsRevealMore reveal={reveal} remaining={visibleRows.length - mountedRows.length} />
      </div>

      {snapshot.team.members.length > 0 && !snapshot.deletedAt ? (
        <CommunicationComposer snapshot={snapshot} onClearFeed={clearFeed} t={t} />
      ) : snapshot.team.members.length > 0 ? (
        // The team is gone: say so instead of leaving the user with no input
        // box and no reason.
        <p className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-2.5 text-[11px] text-[var(--color-text-tertiary)]">
          {t('agentTeams.communication.teamEnded')}
        </p>
      ) : null}
    </section>
  )
}

/** A teammate's display name: its role name, or the bare part of `name@team`. */
function memberDisplayName(member: TeamMember): string {
  return member.name ?? member.agentId.split('@')[0] ?? member.agentId
}

/**
 * The Chinese label of a member: the label of its role when it has one, so
 * `team-debugger` reads as 排错员. Names the user chose pass through.
 */
function localizeMemberName(member: TeamMember): string {
  return teamRoleLabel(member.agentType) || memberDisplayName(member)
}

/**
 * The Chinese label for whoever a message came from or went to. Resolves the
 * identity against the roster first, so `team-debugger` reads as 排错员.
 */
function localizedParticipantName(value: string, snapshot: TeamWorkbenchSnapshot): string {
  const { member } = resolveTeamMemberIdentity(snapshot.team, value)
  return localizeMemberName(member)
}

/**
 * The server answers with a code for every refusal the user can act on. Show
 * what actually went wrong instead of one generic failure.
 */
function groupChatErrorText(error: unknown, t: TranslationFn): string {
  const code = error instanceof ApiError
    ? (typeof (error.body as { error?: unknown })?.error === 'string'
      ? String((error.body as { error?: unknown }).error)
      : '')
    : ''
  switch (code) {
    case 'TEAM_NOT_RUNNING': return t('agentTeams.communication.errTeamStopped')
    case 'TEAM_NOT_APPROVED': return t('agentTeams.communication.errTeamNotApproved')
    case 'MEMBER_NOT_APPROVED': return t('agentTeams.communication.errMemberNotApproved')
    case 'TEAM_CHANGED': return t('agentTeams.communication.errTeamChanged')
    case 'MAILBOX_UNAVAILABLE': return t('agentTeams.communication.errMailbox')
    default: return t('agentTeams.communication.sendFailed')
  }
}

/**
 * The feed's own group-chat composer. `@` opens the member picker and the
 * picked member receives the text; without a mention the group host answers.
 * One POST per message — routing and the shared discussion context are the
 * server's job.
 */
function CommunicationComposer({
  snapshot,
  onClearFeed,
  t,
}: {
  snapshot: TeamWorkbenchSnapshot
  /** Clears the local scroll view back to the newest page. */
  onClearFeed?: () => void
  t: TranslationFn
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [undelivered, setUndelivered] = useState<string[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const members = snapshot.team.members

  // A trailing `@query` that the user is still typing drives the picker.
  const mentionQuery = /@([^\s@]*)$/.exec(text)?.[1] ?? null
  const pickerOpen = mentionQuery !== null && !sending
  const matches = useMemo<Array<TeamMember | typeof ALL_MENTION>>(() => {
    if (mentionQuery === null) return []
    const query = mentionQuery.toLowerCase()
    const people = members.filter((member) => {
      // Search by the Chinese label and the role id too: the picker shows
      // 排错员, but typing team-debugger must find it as well.
      const haystack = [memberDisplayName(member), localizeMemberName(member), member.agentType, member.agentId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return !query || haystack.includes(query)
    })
    const broadcast = !query || 'all'.includes(query) || ALL_MENTION.name.includes(query) ? [ALL_MENTION] : []
    return [...broadcast, ...people]
  }, [members, mentionQuery])
  const active = matches[Math.min(activeIndex, Math.max(0, matches.length - 1))]

  const pick = (member: TeamMember | typeof ALL_MENTION) => {
    // The Chinese label goes into the box; the server accepts it as an alias
    // for the member's own name, so @排错员 reaches team-debugger.
    setText((current) => current.replace(/@([^\s@]*)$/, `@${isAllMention(member) ? ALL_MENTION.name : localizeMemberName(member)} `))
    setActiveIndex(0)
    inputRef.current?.focus()
  }

  const send = async () => {
    const body = text.trim()
    if (!body || sending) return
    setSending(true)
    setError(null)
    setUndelivered([])
    try {
      const result = await teamsApi.sendGroupMessage(snapshot.team.name, body, snapshot.team.incarnationId ?? '')
      setText('')
      // The message reached everyone else; say who did not get it instead of resending.
      setUndelivered(result.undeliveredTo ?? [])
    } catch (error) {
      // Keep the draft so the send can be retried; one delivery means a retry
      // never duplicates the message into other members' mailboxes.
      setError(groupChatErrorText(error, t))
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (pickerOpen && matches.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIndex((index) => (index + 1) % matches.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIndex((index) => (index - 1 + matches.length) % matches.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        if (active) pick(active)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setText((current) => current.replace(/@([^\s@]*)$/, ''))
        return
      }
    }
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send()
    }
  }

  const placeholder = t('agentTeams.communication.composePlaceholder')
  const mentionMenu = mentionMenuOpen || (pickerOpen && matches.length > 0)

  return (
    <div className="relative shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-2">
      {mentionMenu && matches.length > 0 ? (
        <ul
          role="listbox"
          aria-label={t('agentTeams.communication.mentionMembers')}
          className="dropdown-glass popover-motion absolute bottom-full left-2 right-2 z-[var(--z-dropdown)] mb-1.5 max-h-52 overflow-y-auto rounded-[var(--radius-lg)] p-1"
        >
          {matches.map((member) => (
            <li key={member.agentId} role="option" aria-selected={member === active}>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  pick(member)
                  setMentionMenuOpen(false)
                }}
                className={[
                  'flex w-full min-w-0 items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left outline-none',
                  member === active
                    ? 'bg-[var(--color-surface-hover)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]',
                ].join(' ')}
              >
                <span className="min-w-0 truncate font-mono text-xs">
                  {isAllMention(member) ? ALL_MENTION.name : localizeMemberName(member)}
                </span>
                <span className="min-w-0 truncate text-[11px] text-[var(--color-text-tertiary)]">
                  {isAllMention(member) ? '' : (teamRoleLabel(member.agentType) || member.role)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {/* The main chat's composer language (composer-glass 2xl shell, tools row
          inside, key-shaped send) — the group chat wears the app's own clothes. */}
      <p data-testid="agent-teams-composer-as" className="mb-1.5 ml-2 flex items-center gap-1.5 text-[12px] text-[var(--color-text-secondary)]">
        <span
          className="inline-flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-full bg-[var(--color-primary)] text-[9px] font-semibold text-[var(--color-on-primary)]"
          aria-hidden="true"
        >
          我
        </span>
        {t('agentTeams.communication.composerAs', { name: t('agentTeams.communication.tagYou') })}
      </p>
      <div className="composer-glass relative flex flex-col rounded-[var(--radius-2xl)] p-2 transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-[var(--color-outline)]">
        <input
          ref={inputRef}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setActiveIndex(0)
            setMentionMenuOpen(false)
            setError(null)
          }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          className="min-h-8 min-w-0 flex-1 bg-transparent px-1.5 py-1.5 text-[13px] leading-relaxed text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)]"
        />
        <div className="flex min-w-0 items-center justify-between gap-2 pt-1.5">
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="agent-teams-composer-mention"
              aria-label={t('agentTeams.communication.mentionMembers')}
              aria-expanded={mentionMenu}
              onClick={() => {
                setMentionMenuOpen((open) => !open)
                inputRef.current?.focus()
              }}
              className="v6c-pressable inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-card-inner)] text-[13px] font-semibold text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-info)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              @
            </button>
            <button
              type="button"
              data-testid="agent-teams-composer-clear"
              onClick={() => {
                onClearFeed?.()
                setError(null)
              }}
              className="rounded-[var(--radius-card-inner)] px-1.5 py-1 text-[10px] text-[var(--color-text-tertiary)] outline-none transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              {t('agentTeams.communication.clearScreen')}
            </button>
          </div>
          <Button
            variant="accent"
            size="md"
            shape="key"
            loading={sending}
            disabled={!text.trim() || sending}
            onClick={() => void send()}
            aria-label={t('agentTeams.communication.send')}
            icon={<ArrowUp data-icon="send" size={16} strokeWidth={1.75} aria-hidden="true" />}
          />
        </div>
      </div>

      {error ? (
        <p role="alert" className="mt-1 px-1 text-[11px] text-[var(--color-error)]">
          {error}
        </p>
      ) : null}
      {undelivered.length > 0 ? (
        <p data-testid="agent-teams-undelivered" className="mt-1 px-1 text-[11px] text-[var(--color-text-tertiary)]">
          {t('agentTeams.communication.undelivered', { names: undelivered.join(', ') })}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Memoized so the workbench's one-second clock and canvas hover focus, which
 * re-render this feed without changing the snapshot, leave mounted rows alone.
 */
const FeedRow = memo(function FeedRow({
  message,
  body,
  category,
  repeats,
  isLatest,
  timeGroupLabel,
  snapshot,
  onFocusTask,
  pinned,
  onTogglePin,
  t,
}: {
  message: TeamWorkbenchMessage
  body: WorkbenchMessageBody
  category: FeedCategory
  /** How many identical signals in a row this one stands for. */
  repeats: number
  isLatest: boolean
  /** Set when this row starts a new 5-minute time group; renders the divider. */
  timeGroupLabel: string | null
  snapshot: TeamWorkbenchSnapshot
  onFocusTask?: (taskId: string | null) => void
  pinned: boolean
  onTogglePin: (messageId: string, pinned: boolean) => void
  t: TranslationFn
}) {
  const [expanded, setExpanded] = useState(false)
  const focusedTaskId = (body.kind === 'assignment' ? body.taskId : undefined) ?? message.taskId
  const time = formatWorkbenchMessageTime(message.timestamp)
  const text = rowDisplayText(message, body, category, t)
  const compact = isCompactRow(body, category)
  const openMemberSession = useTeamStore((state) => state.openMemberSession)
  const rowProps = {
    'data-testid': `agent-teams-message-${message.id}`,
    'data-find-row': message.id,
    'data-message-body': body.kind,
    'data-message-kind': message.kind,
    'data-message-category': category,
    onMouseEnter: focusedTaskId ? () => onFocusTask?.(focusedTaskId) : undefined,
    onMouseLeave: focusedTaskId ? () => onFocusTask?.(null) : undefined,
  }

  if (compact) {
    return (
      <article
        {...rowProps}
        className="bg-[var(--color-surface-container-low)] px-3.5 py-2"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: categoryAccent(category) }}
            aria-hidden="true"
          />
          <span
            className="shrink-0 text-[11px] font-semibold"
            style={{ color: categoryAccent(category) }}
          >
            {categoryLabel(category, t)}
          </span>
          <p
            data-testid={`agent-teams-message-${message.id}-body`}
            className="min-w-0 flex-1 truncate text-xs leading-[1.4] text-[var(--color-text-secondary)]"
            title={text}
          >
            {text}
          </p>
          {message.taskId ? (
            <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-text-tertiary)]">
              #{message.taskId}
            </span>
          ) : null}
          {repeats > 1 ? (
            <span
              data-testid={`agent-teams-message-${message.id}-repeats`}
              className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
            >
              ×{repeats}
            </span>
          ) : null}
          <time
            dateTime={message.timestamp}
            className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
          >
            {time}
          </time>
        </div>
      </article>
    )
  }

  const isTruncatable = text.length > COLLAPSED_BODY_CHARS
  const collapsed = isTruncatable && !expanded
  const recipient = message.kind === 'broadcast'
    ? t('agentTeams.communication.everyone')
    : message.to
  const senderParticipant = resolveParticipant(message.from, snapshot, 0)
  const recipientParticipant = message.kind === 'direct'
    ? resolveParticipant(message.to, snapshot, 1)
    : null
  const openMember = (participant: MessageParticipant) => {
    if (!participant.member) return
    openMemberSession(participant.member, snapshot.team, snapshot)
  }
  const Icon = transportIcon(message.kind)
  // Pachat-style: the user's own group messages sit on the right, everyone
  // else on the left. The server addresses the user's chat as `from: 'user'`.
  const isOwnMessage = message.from === 'user'
  const isLeadSender = isLeadIdentity(message.from, snapshot)

  return (
    <article
      {...rowProps}
      data-message-own={isOwnMessage ? 'true' : 'false'}
      className={[
        'relative mx-auto w-full max-w-[880px] px-6 py-2.5',
        isOwnMessage ? 'flex flex-row-reverse' : '',
      ].filter(Boolean).join(' ')}
    >
      {timeGroupLabel ? (
        <div
          data-testid={`agent-teams-message-${message.id}-time-group`}
          className="absolute inset-x-0 top-0 z-[1] flex justify-center"
          aria-hidden="true"
        >
          <span className="rounded-full bg-[var(--color-surface-container-high)] px-2 py-0.5 font-mono text-[10px] tabular-nums text-[var(--color-text-tertiary)]">
            {timeGroupLabel}
          </span>
        </div>
      ) : null}
      {isLatest ? (
        <span className="absolute bottom-3 left-0 top-3 w-0.5 rounded-r-full bg-[var(--color-info)]" aria-hidden="true" />
      ) : null}

      {/* Pachat-style: avatar beside a column of name + identity tag + time, then the bubble. */}
      <div className={['flex min-w-0 max-w-[84%] items-start gap-2.5', isOwnMessage ? 'ml-auto flex-row-reverse' : ''].filter(Boolean).join(' ')}>
        <ParticipantFigure
          participant={senderParticipant}
          name={message.from}
          nameTestId={`agent-teams-message-${message.id}-from`}
          avatarTestId={`agent-teams-message-${message.id}-from-avatar`}
          onOpen={senderParticipant.member ? () => openMember(senderParticipant) : undefined}
          t={t}
          bubbleLayout
        />
        <div className={['min-w-0 flex-1', isOwnMessage ? 'flex flex-col items-end' : ''].filter(Boolean).join(' ')}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              data-testid={`agent-teams-message-${message.id}-from`}
              className="min-w-0 truncate text-[11px] font-semibold"
              style={{ color: senderParticipant.accent }}
            >
              {localizedParticipantName(message.from, snapshot)}
            </span>
            {isOwnMessage ? (
              <span className="shrink-0 rounded-full bg-[var(--color-text-primary)] px-1.5 text-[10px] font-semibold leading-[17px] text-[var(--color-surface)]">
                {t('agentTeams.communication.tagYou')}
              </span>
            ) : isLeadSender ? (
              <span className="shrink-0 rounded-full bg-[var(--color-tertiary-container)] px-1.5 text-[10px] font-semibold leading-[17px] text-[var(--color-tertiary)]">
                {t('agentTeams.communication.tagLead')}
              </span>
            ) : null}
            <time
              dateTime={message.timestamp}
              className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--color-text-tertiary)]"
            >
              {time}
            </time>
            <span
              className={[
                'inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border px-1.5 py-0.5 text-[10px] font-semibold',
                categoryTagClass(category),
              ].join(' ')}
            >
              <Icon size={10} strokeWidth={1.75} aria-hidden="true" />
              {categoryLabel(category, t)}
            </span>
            {message.taskId ? (
              <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-text-tertiary)]">
                #{message.taskId}
              </span>
            ) : null}
            {repeats > 1 ? (
              <span
                data-testid={`agent-teams-message-${message.id}-repeats`}
                className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--color-text-tertiary)]"
              >
                ×{repeats}
              </span>
            ) : null}
            <button
              type="button"
              data-testid={`agent-teams-message-${message.id}-pin`}
              aria-pressed={pinned}
              aria-label={pinned ? t('agentTeams.communication.unpin') : t('agentTeams.communication.pin')}
              onClick={() => onTogglePin(message.id, !pinned)}
              className="ml-auto shrink-0 rounded-[var(--radius-sm)] p-0.5 text-[var(--color-text-tertiary)] outline-none hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              {pinned ? <PinOff size={12} strokeWidth={1.75} aria-hidden="true" /> : <Pin size={12} strokeWidth={1.75} aria-hidden="true" />}
            </button>
          </div>

          <div
            data-testid={`agent-teams-message-${message.id}-body`}
            data-collapsed={collapsed ? 'true' : 'false'}
            className={[
              'relative mt-1.5 inline-block max-w-full px-3.5 py-2.5 text-[13px] leading-[1.6] text-[var(--color-text-primary)]',
              // Pachat bubble corners: others 6/16/16/16, own 16/6/16/16. The
              // reference shows near-white bubbles with a hairline border —
              // the agent bubble keeps the app's plain surface, own ones the
              // human green tint. No heavy fills or shadows.
              isOwnMessage
                ? 'rounded-[16px_6px_16px_16px] border border-[var(--color-success-border,var(--color-border))] bg-[var(--color-success-container)] text-[var(--color-text-primary)]'
                : 'rounded-[6px_16px_16px_16px] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest,var(--color-surface))]',
            ].join(' ')}
          >
            <div className={collapsed ? 'max-h-[148px] overflow-hidden' : ''}>
              <MarkdownRenderer
                content={highlightMentions(text, snapshot)}
                variant="compact"
                className="prose-p:first:mt-0 prose-p:last:mb-0 prose-p:text-[13px] prose-p:leading-[1.55] prose-li:text-[13px] prose-li:leading-[1.55] prose-headings:first:mt-0 prose-headings:text-[var(--color-text-primary)] prose-code:text-[11px] [&_.mention]:text-[var(--color-info)] [&_.mention]:font-medium prose-blockquote:my-0 prose-blockquote:mb-1.5 prose-blockquote:border-l-[3px] prose-blockquote:border-[var(--color-outline)] prose-blockquote:pl-2.5 prose-blockquote:text-[12px] prose-blockquote:leading-snug prose-blockquote:text-[var(--color-text-tertiary)]"
              />
            </div>
            {collapsed ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-b from-transparent to-[var(--color-surface-container-low)]"
              />
            ) : null}
          </div>

          {isTruncatable ? (
            <button
              type="button"
              onClick={() => setExpanded((current) => !current)}
              className="relative mt-1.5 block rounded-[var(--radius-control)] text-[11px] font-medium text-[var(--color-text-accent)] outline-none transition-[transform,color] duration-200 hover:underline focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] active:scale-[0.98]"
            >
              {t(expanded ? 'agentTeams.communication.collapse' : 'agentTeams.communication.expand')}
            </button>
          ) : null}

          {recipientParticipant || message.kind !== 'direct' ? (
            <div
              data-testid={`agent-teams-message-${message.id}-route`}
              className="mt-1 flex min-w-0 items-center gap-1 text-[10px] text-[var(--color-text-tertiary)]"
            >
              <ArrowRight size={10} strokeWidth={1.75} aria-hidden="true" />
              {recipientParticipant ? (
                <ParticipantFigure
                  participant={recipientParticipant}
                  name={recipient}
                  nameTestId={`agent-teams-message-${message.id}-to`}
                  avatarTestId={`agent-teams-message-${message.id}-to-avatar`}
                  onOpen={recipientParticipant.member ? () => openMember(recipientParticipant) : undefined}
                  t={t}
                  bubbleLayout
                />
              ) : (
                <span
                  data-testid={`agent-teams-message-${message.id}-to`}
                  className="inline-flex min-w-0 items-center gap-1"
                  title={recipient}
                >
                  <Megaphone size={10} strokeWidth={1.75} aria-hidden="true" />
                  <span className="min-w-0 truncate font-mono text-[10px]">
                    {localizedParticipantName(recipient, snapshot)}
                  </span>
                </span>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  )
})

function ParticipantFigure({
  participant,
  name,
  nameTestId,
  avatarTestId,
  onOpen,
  t,
  bubbleLayout = false,
}: {
  participant: MessageParticipant
  name: string
  nameTestId: string
  avatarTestId: string
  /** Present only for real team members: clicking jumps into their session. */
  onOpen?: () => void
  t: TranslationFn
  /** Bubble mode: avatar only (the name lives in the bubble's header row). */
  bubbleLayout?: boolean
}) {
  return (
    <span
      className={[
        'inline-flex min-w-0 items-center gap-1.5',
        bubbleLayout ? 'shrink-0 flex-col self-start' : 'flex-1',
      ].join(' ')}
      title={participant.member ? localizeMemberName(participant.member) : name}
    >
      <span
        data-testid={avatarTestId}
        data-avatar-key={participant.avatarKey}
        aria-hidden="true"
        className={[
          'relative shrink-0',
          bubbleLayout ? 'h-[34px] w-[34px]' : 'h-[22px] w-[22px]',
        ].join(' ')}
      >
        <img
          src={MEMBER_AVATARS[participant.avatarKey]}
          alt=""
          draggable={false}
          className="h-full w-full select-none object-contain"
        />
        <span
          className={[
            'absolute left-1/2 -translate-x-1/2 rounded-full border border-[var(--color-surface)]',
            bubbleLayout ? 'bottom-0 h-1 w-4' : 'bottom-0 h-0.5 w-3',
          ].join(' ')}
          style={{ background: participant.accent }}
        />
      </span>
      {bubbleLayout ? (
        <span
          data-testid={nameTestId}
          className="sr-only"
        >
          {participant.member ? localizeMemberName(participant.member) : name}
        </span>
      ) : null}
      {bubbleLayout && onOpen ? (
        <button
          type="button"
          data-testid={`${nameTestId}-open`}
          aria-label={t('agentTeams.communication.openSession')}
          onClick={(event) => {
            event.stopPropagation()
            onOpen()
          }}
          className="inline-flex shrink-0 items-center justify-center rounded-[var(--radius-xs)] p-0.5 text-[var(--color-text-tertiary)] outline-none transition-[color,background-color] duration-150 hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
        >
          <SquareArrowOutUpRight size={11} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : null}
      {!bubbleLayout ? (
        <>
          <span
            data-testid={nameTestId}
            className="min-w-0 truncate font-mono text-[11px] font-medium text-[var(--color-text-secondary)]"
          >
            {participant.member ? localizeMemberName(participant.member) : name}
          </span>
          {onOpen ? (
            <button
              type="button"
              data-testid={`${nameTestId}-open`}
              aria-label={t('agentTeams.communication.openSession')}
              onClick={(event) => {
                event.stopPropagation()
                onOpen()
              }}
              className="inline-flex shrink-0 items-center justify-center rounded-[var(--radius-xs)] p-0.5 text-[var(--color-text-tertiary)] outline-none transition-[color,background-color] duration-150 hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              <SquareArrowOutUpRight size={11} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : null}
        </>
      ) : null}
    </span>
  )
}
