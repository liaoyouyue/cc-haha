import { Bug, SearchCheck, Users, Shuffle } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from '@/i18n'
import { ActionDialog } from '@/components/ui/ActionDialog'
import type { AgentTeamPresetKey } from '@/lib/agentTeamRequest'

type Formation = {
  key: AgentTeamPresetKey | null
  icon: LucideIcon
  labelKey: string
  descKey: string
}

const FORMATIONS: Formation[] = [
  { key: 'debug', icon: Bug, labelKey: 'agentTeams.preset.debug', descKey: 'agentTeams.preset.debugDesc' },
  { key: 'review', icon: SearchCheck, labelKey: 'agentTeams.preset.review', descKey: 'agentTeams.preset.reviewDesc' },
  { key: 'feature', icon: Users, labelKey: 'agentTeams.preset.feature', descKey: 'agentTeams.preset.featureDesc' },
  { key: 'custom', icon: Shuffle, labelKey: 'agentTeams.preset.custom', descKey: 'agentTeams.preset.customDesc' },
]

/**
 * "Staff first, then task": picking a formation arms Agent Team with a fixed
 * roster instruction, so the next message plans that team directly instead of
 * the model inventing one. Shown instead of the plain cost notice when arming
 * from the composer's + menu.
 */
export function AgentTeamPresetDialog({
  open,
  onPick,
  onClose,
}: {
  open: boolean
  onPick: (key: AgentTeamPresetKey | null) => void
  onClose: () => void
}) {
  const t = useTranslation()
  return (
    <ActionDialog
      open={open}
      onClose={onClose}
      title={t('agentTeams.preset.title')}
      width={480}
      body={(
        <div className="space-y-2">
          <p className="text-[12px] leading-[1.55] text-[var(--color-text-tertiary)]">
            {t('agentTeams.preset.hint')}
          </p>
          <div className="grid grid-cols-2 gap-2">
            {FORMATIONS.map(({ key, icon: Icon, labelKey, descKey }) => (
              <button
                key={labelKey}
                type="button"
                data-testid={`agent-team-preset-${key ?? 'custom'}`}
                onClick={() => onPick(key)}
                className="flex flex-col items-start gap-1 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5 text-left outline-none transition-[border-color,background-color] duration-150 hover:border-[var(--color-border-focus)] hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              >
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--color-text-primary)]">
                  <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                  {t(labelKey as never)}
                </span>
                <span className="text-[11px] leading-[1.45] text-[var(--color-text-tertiary)]">
                  {t(descKey as never)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      actions={[
        { label: t('common.cancel'), onClick: onClose, variant: 'secondary' },
      ]}
    />
  )
}
