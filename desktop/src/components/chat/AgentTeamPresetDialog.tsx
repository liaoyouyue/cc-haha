import { useState } from 'react'
import { Bug, Plus, SearchCheck, Users, Shuffle, X, MessageSquareText, Smartphone, Code2, Wrench, BookOpen } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from '@/i18n'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { ModelSelector } from '@/components/controls/ModelSelector'
import { AGENT_TEAM_PRESETS, type AgentTeamPresetKey, type AgentTeamRosterEntry } from '@/lib/agentTeamRequest'
import { teamRoleLabel } from '../../../../src/shared/teamRoleLabels'
import type { RuntimeSelection } from '@/types/runtime'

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
  { key: 'wechat', icon: MessageSquareText, labelKey: 'agentTeams.preset.wechat', descKey: 'agentTeams.preset.wechatDesc' },
  { key: 'miniprogram', icon: Smartphone, labelKey: 'agentTeams.preset.miniprogram', descKey: 'agentTeams.preset.miniprogramDesc' },
  { key: 'cchh', icon: Code2, labelKey: 'agentTeams.preset.cchh', descKey: 'agentTeams.preset.cchhDesc' },
  { key: 'ops', icon: Wrench, labelKey: 'agentTeams.preset.ops', descKey: 'agentTeams.preset.opsDesc' },
  { key: 'research', icon: BookOpen, labelKey: 'agentTeams.preset.research', descKey: 'agentTeams.preset.researchDesc' },
  { key: 'custom', icon: Shuffle, labelKey: 'agentTeams.preset.custom', descKey: 'agentTeams.preset.customDesc' },
]

const ROLE_OPTIONS = ['team-lead', 'team-implementer', 'team-debugger', 'team-reviewer'] as const

/** Member names must be unique, so a repeated role gets a number. */
function uniqueLabel(rows: Draft[], base: string): string {
  if (!rows.some(row => row.label === base)) return base
  let suffix = 2
  while (rows.some(row => row.label === `${base}${suffix}`)) suffix += 1
  return `${base}${suffix}`
}

type Draft = { role: string, label: string, runtime: RuntimeSelection | undefined }

/**
 * 拉人组队: pick a ready-made formation, or hand-pick teammates (each with its
 * own provider/model). Picking anything arms Agent Team so the user's next
 * message is the task — no separate plan-card editing step.
 */
export function AgentTeamPresetDialog({
  open,
  onPickRoster,
  onClose,
}: {
  open: boolean
  onPickRoster: (roster: AgentTeamRosterEntry[]) => void
  onClose: () => void
}) {
  const t = useTranslation()
  const [draft, setDraft] = useState<Draft[]>([{ role: 'team-lead', label: '组长', runtime: undefined }])

  const addRow = () => {
    const used = new Set(draft.map(row => row.role))
    const next = ROLE_OPTIONS.find(role => !used.has(role)) ?? 'team-implementer'
    setDraft(current => [...current, { role: next, label: uniqueLabel(current, teamRoleLabel(next)), runtime: undefined }])
  }
  const removeRow = (index: number) => {
    setDraft(current => current.filter((_, i) => i !== index))
  }
  const setRole = (index: number, role: string) => {
    setDraft(current => current.map((row, i) => (i === index
      ? { ...row, role, label: uniqueLabel(current, teamRoleLabel(role)) }
      : row)))
  }
  const setLabel = (index: number, label: string) => {
    setDraft(current => current.map((row, i) => (i === index ? { ...row, label } : row)))
  }
  const setRuntime = (index: number, runtime: RuntimeSelection) => {
    setDraft(current => current.map((row, i) => (i === index ? { ...row, runtime } : row)))
  }

  // Two members with the same name would share a mailbox.
  const duplicateLabels = draft
    .map(row => row.label.trim())
    .filter((label, index, all) => label.length > 0 && all.indexOf(label) !== index)

  const confirmRoster = () => {
    if (duplicateLabels.length > 0) return
    onPickRoster(draft.map(row => ({
      role: row.role,
      label: row.label.trim() || teamRoleLabel(row.role),
      ...(row.runtime ? { model: row.runtime.modelId } : {}),
    })))
    setDraft([{ role: 'team-lead', label: '组长', runtime: undefined }])
  }

  // Picking a formation pre-fills the editable roster below; the user can
  // rename rows, add people, or trim the team before actually opening the group.
  const applyPreset = (key: AgentTeamPresetKey | null) => {
    if (key === null || key === 'custom') {
      setDraft([{ role: 'team-lead', label: '组长', runtime: undefined }])
      return
    }
    const preset = AGENT_TEAM_PRESETS.find(p => p.key === key)
    if (!preset) return
    setDraft(preset.roster.map(entry => ({ role: entry.role, label: entry.label ?? teamRoleLabel(entry.role), runtime: undefined })))
  }

  return (
    <ActionDialog
      open={open}
      onClose={onClose}
      title={t('agentTeams.preset.title')}
      width={560}
      body={(
        <div className="space-y-4">
          <p className="text-[12px] leading-[1.55] text-[var(--color-text-tertiary)]">
            {t('agentTeams.preset.hint')}
          </p>

          <div className="grid grid-cols-2 gap-2">
            {FORMATIONS.map(({ key, icon: Icon, labelKey, descKey }) => (
              <button
                key={labelKey}
                type="button"
                data-testid={`agent-team-preset-${key ?? 'custom'}`}
                onClick={() => applyPreset(key)}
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

          <div className="border-t border-[var(--color-border)] pt-3">
            <div className="flex items-center justify-between">
              <h4 className="text-[12px] font-semibold text-[var(--color-text-secondary)]">
                {t('agentTeams.preset.pickMembers')}
              </h4>
              <button
                type="button"
                data-testid="agent-team-roster-add"
                onClick={addRow}
                className="inline-flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--color-border)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] outline-none transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              >
                <Plus size={12} strokeWidth={1.75} aria-hidden="true" />
                {t('agentTeams.preset.addMember')}
              </button>
            </div>

            <div className="mt-2 space-y-2">
              {draft.map((row, index) => (
                <div key={index} className="flex min-w-0 items-center gap-1.5" data-testid={`agent-team-roster-row-${index}`}>
                  <select
                    aria-label={t('agentTeams.preset.role')}
                    value={row.role}
                    onChange={(event) => setRole(index, event.target.value)}
                    className="h-8 shrink-0 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-[11px] text-[var(--color-text-primary)] outline-none focus:border-[var(--color-border-focus)]"
                  >
                    {ROLE_OPTIONS.map(role => (
                      <option key={role} value={role}>{t(`agentTeams.preset.role.${role}`)}</option>
                    ))}
                  </select>
                  <input
                    aria-label={t('agentTeams.preset.memberName')}
                    value={row.label}
                    onChange={(event) => setLabel(index, event.target.value)}
                    className="h-8 w-24 shrink-0 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-[11px] text-[var(--color-text-primary)] outline-none focus:border-[var(--color-border-focus)]"
                  />
                  <div className="min-w-0 flex-1">
                    <ModelSelector
                      appearance="field"
                      fluid
                      ariaLabel={`${row.role} · ${t('teamPlan.model')}`}
                      runtimeSelection={row.runtime}
                      onRuntimeSelectionChange={(runtime) => setRuntime(index, runtime)}
                    />
                  </div>
                  {draft.length > 1 ? (
                    <button
                      type="button"
                      aria-label={t('agentTeams.preset.removeMember')}
                      onClick={() => removeRow(index)}
                      className="shrink-0 rounded-[var(--radius-xs)] p-1 text-[var(--color-text-tertiary)] outline-none hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
                    >
                      <X size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>

            {/* The primary action lives in the body, not the dialog footer: a
                full-width button is impossible to miss and matches the
                "create the group" moment of a chat app. */}
            <button
              type="button"
              data-testid="agent-team-start-group"
              onClick={confirmRoster}
              disabled={draft.length === 0 || duplicateLabels.length > 0}
              className="mt-3 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--color-primary)] text-[13px] font-semibold text-[var(--color-on-primary)] outline-none transition-colors hover:bg-[var(--color-primary-container)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Users size={14} strokeWidth={1.75} aria-hidden="true" />
              {t('agentTeams.preset.startGroup')}
            </button>
            {duplicateLabels.length > 0 ? (
              <p role="alert" className="mt-1.5 text-[11px] text-[var(--color-error)]">
                {t('agentTeams.preset.duplicateName', { names: [...new Set(duplicateLabels)].join('、') })}
              </p>
            ) : null}
          </div>
        </div>
      )}
      actions={[
        { label: t('common.cancel'), onClick: onClose, variant: 'secondary' },
      ]}
    />
  )
}
