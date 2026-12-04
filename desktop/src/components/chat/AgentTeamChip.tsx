import { Users, X } from 'lucide-react'
import { useTranslation } from '@/i18n'
import { MEMBER_AVATARS } from '@/components/agentTeams/agentTeamsAvatars'
import { getMemberAvatarKey } from '@/components/agentTeams/agentTeamsModel'
import type { AgentTeamRosterEntry } from '@/lib/agentTeamRequest'
import type { TeamMember } from '@/types/team'

/** Avatars shown before the count takes over, so the chip never grows wide. */
const MAX_FACES = 4

function rosterMember(role: string): TeamMember {
  return { agentId: role, name: role, role, status: 'idle' }
}

/**
 * Shown in the composer toolbar while Agent Team is armed for the next
 * message. With a hand-picked roster it shows the faces that just joined —
 * "the group exists" feedback right where the task gets typed. Without
 * `onRemove` it is the read-only record on a sent message.
 */
export function AgentTeamChip({
  onRemove,
  touch = false,
  roster = [],
}: {
  onRemove?(): void
  touch?: boolean
  roster?: AgentTeamRosterEntry[]
}) {
  const t = useTranslation()
  const faces = roster.slice(0, MAX_FACES)
  const overflow = roster.length - faces.length
  const label = roster.length > 0
    ? t('chat.capabilities.teamsCount', { count: roster.length })
    : t('chat.capabilities.teams')
  return (
    <span
      data-testid="agent-team-chip"
      className={`control-bevel inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--color-primary-fixed-dim)] bg-[var(--color-brand-soft)] ${onRemove ? 'pl-2' : 'px-2'} text-xs font-medium text-[var(--color-on-brand-soft)] ${touch ? 'h-9' : 'h-6'}`}
    >
      {faces.length > 0 ? (
        <span className="flex shrink-0 items-center" aria-hidden="true">
          {faces.map((entry, index) => (
            <span
              key={`${entry.role}-${index}`}
              data-testid={`agent-team-chip-face-${index}`}
              className="inline-flex h-[16px] w-[16px] items-center justify-center rounded-full bg-[var(--color-surface-container)] ring-1 ring-[var(--color-surface)]"
              style={{ marginLeft: index === 0 ? 0 : -5, zIndex: faces.length - index }}
            >
              <img
                src={MEMBER_AVATARS[getMemberAvatarKey(rosterMember(entry.role), entry.role === 'team-lead')]}
                alt=""
                draggable={false}
                className="h-[14px] w-[14px] select-none object-contain"
              />
            </span>
          ))}
          {overflow > 0 ? (
            <span className="ml-0.5 font-mono text-[10px] tabular-nums">+{overflow}</span>
          ) : null}
        </span>
      ) : (
        <Users size={12} strokeWidth={1.75} aria-hidden="true" />
      )}
      {label}
      {onRemove ? <button
        type="button"
        onClick={onRemove}
        aria-label={t('chat.capabilities.teamRemove')}
        className={`inline-flex items-center justify-center rounded-[var(--radius-xs)] hover:bg-[var(--color-brand-soft-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${touch ? 'h-9 w-9' : 'h-6 w-6'}`}
      >
        <X size={12} strokeWidth={1.75} aria-hidden="true" />
      </button> : null}
    </span>
  )
}
