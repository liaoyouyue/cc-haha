/**
 * Chinese labels for the built-in team roles.
 *
 * The team member's `name` stays English (`team-debugger`) because @routing,
 * SendMessage targets, mailbox paths and the plan ledger all key off it. The
 * UI shows the Chinese label instead, and the server accepts either spelling
 * in an @mention so "@排错员" reaches the member named `team-debugger`.
 */
export const TEAM_ROLE_LABELS: Readonly<Record<string, string>> = {
  'team-lead': '组长',
  'team-implementer': '开发员',
  'team-debugger': '排错员',
  'team-reviewer': '审查员',
}

/** The Chinese label for a role id, or the id itself when it is not a known role. */
export function teamRoleLabel(role: string | undefined): string {
  if (!role) return ''
  return TEAM_ROLE_LABELS[role] ?? role
}

/**
 * Every spelling that may address a member in an @mention: the member's own
 * name plus the Chinese label of its role. Only the built-in roles get an
 * alias — an arbitrary role string is not an address, it would swallow the
 * prefix of a longer name. When two members share a role the alias would be
 * ambiguous, so the name alone addresses them.
 */
export function teamMemberAliases(name: string, role: string | undefined): string[] {
  const label = role ? TEAM_ROLE_LABELS[role] : undefined
  if (!label || label === name) return [name]
  return [name, label]
}
