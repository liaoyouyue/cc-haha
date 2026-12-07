import type { TeamMember, TeamWorkbenchSnapshot } from '../../types/team'
import { MEMBER_AVATARS } from './agentTeamsAvatars'
import { getMemberAvatarKey, getMemberWorkState, memberLabel } from './agentTeamsModel'
import { useTranslation, type TranslationKey } from '../../i18n'

type TranslationFn = ReturnType<typeof useTranslation>

function memberStateLabel(state: ReturnType<typeof getMemberWorkState>, member: TeamMember, t: TranslationFn): string {
  return state === 'retrying'
    ? t('agentTeams.member.retrying', { attempt: member.autoRetry?.attempt ?? '?', max: member.autoRetry?.max ?? '?' })
    : t(`agentTeams.member.${state}` as TranslationKey)
}

/** 在线状态点颜色：干活=蓝，出错=红，其他=灰。 */
function stateDotColor(state: ReturnType<typeof getMemberWorkState>): string {
  if (state === 'working') return 'var(--color-info)'
  if (state === 'error') return 'var(--color-error)'
  if (state === 'retrying') return 'var(--color-warning)'
  return 'var(--color-text-tertiary)'
}

/**
 * WeChat/QQ 风格的成员侧栏：头像+中文名+在线状态，点成员 = 输入框插入 @名字。
 * 只在群聊里渲染，因此拿到的 snapshot 一定属于当前活跃团队。
 */
export function AgentTeamsMemberSidebar({
  snapshot,
  onMemberSelect,
}: {
  snapshot: TeamWorkbenchSnapshot
  onMemberSelect: (member: TeamMember) => void
}) {
  const t = useTranslation()
  const members = snapshot.team.members
  const leadAgentId = snapshot.team.leadAgentId

  return (
    <aside
      data-testid="agent-teams-member-sidebar"
      aria-label={t('agentTeams.communication.mentionMembers')}
      className="flex w-[224px] shrink-0 flex-col border-l border-[var(--color-border)] bg-[var(--color-surface-container-low)]"
    >
      <div className="shrink-0 px-3 pb-1.5 pt-3 text-[11px] font-semibold text-[var(--color-text-secondary)]">
        {t('agentTeams.communication.membersTitle', { count: members.length })}
      </div>
      <div className="scrollbar-autohide min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {members.map((member) => {
          const isLead = member.agentId === leadAgentId
          const state = getMemberWorkState(member, { isLead })
          return (
            <button
              key={member.agentId}
              type="button"
              data-testid={`agent-teams-sidebar-member-${memberLabel(member)}`}
              onClick={() => onMemberSelect(member)}
              title={memberLabel(member)}
              className="flex w-full min-w-0 items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left outline-none transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              <span className="relative shrink-0">
                <img
                  src={MEMBER_AVATARS[getMemberAvatarKey(member, isLead)]}
                  alt=""
                  draggable={false}
                  className="h-7 w-7 select-none rounded-full object-contain"
                />
                <span
                  className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border border-[var(--color-surface-container-low)]"
                  style={{ background: stateDotColor(state) }}
                  aria-hidden="true"
                />
              </span>
              <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--color-text-primary)]">
                {memberLabel(member)}
              </span>
              <span className="shrink-0 text-[10px] text-[var(--color-text-tertiary)]">
                {memberStateLabel(state, member, t)}
              </span>
            </button>
          )
        })}
      </div>
    </aside>
  )
}
