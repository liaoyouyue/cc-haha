/**
 * The message wrapper behind the composer's Agent Team switch.
 *
 * Armed, the next message goes to the model with a fixed instruction block in
 * front of it, while the bubble shows only what the user typed. The block has
 * a tag of its own so a reloaded transcript can drop it again; its text is
 * English on purpose, since it talks to the model, not the user.
 */

const OPEN_TAG = '<agent-team-request>'
const CLOSE_TAG = '</agent-team-request>'

export const AGENT_TEAM_REQUEST_INSTRUCTION =
  'Use an Agent Team for this request: create a team, split the goal below into tasks with clear owners, '
  + 'and coordinate the teammates until the goal is done.'

const REQUEST_BLOCK = new RegExp(`${OPEN_TAG}[\\s\\S]*?${CLOSE_TAG}\\n*`)
const LEADING_SWARM_COMMAND = /^\/swarm(?:\s|$)/i

export function withAgentTeamRequest(content: string): string {
  const block = `${OPEN_TAG}\n${AGENT_TEAM_REQUEST_INSTRUCTION}\n${CLOSE_TAG}`
  return content ? `${block}\n\n${content}` : block
}

/**
 * Formation presets: the user picks one in the composer, and the wrapped
 * instruction tells the model to staff that exact roster instead of deciding
 * one itself. Same tag wrapper, so transcript reload strips it the same way.
 */
export type AgentTeamPresetKey = 'debug' | 'review' | 'feature' | 'wechat' | 'miniprogram' | 'cchh' | 'ops' | 'research' | 'custom'

/** One hand-picked teammate: a role the model must staff, optionally on a chosen model. */
export type AgentTeamRosterEntry = {
  role: string
  /** The Chinese name the member should carry, shown in the picker. */
  label?: string
  model?: string
}

export const AGENT_TEAM_PRESETS: ReadonlyArray<{
  key: AgentTeamPresetKey
  /** Default roster shown in the picker; the user can rename / add / remove rows. */
  roster: AgentTeamRosterEntry[]
  instruction: string
}> = [
  {
    key: 'debug',
    roster: [{ role: 'team-debugger', label: '排错员1' }, { role: 'team-debugger', label: '排错员2' }, { role: 'team-debugger', label: '排错员3' }],
    instruction: 'Use an Agent Team to debug: spawn 3 team-debugger agents, each investigating a different hypothesis, '
      + 'and have them report evidence to the lead who synthesizes the root cause.',
  },
  {
    key: 'review',
    roster: [{ role: 'team-reviewer', label: '审查员1' }, { role: 'team-reviewer', label: '审查员2' }, { role: 'team-reviewer', label: '审查员3' }],
    instruction: 'Use an Agent Team to review: spawn 3 team-reviewer agents covering security, performance, and architecture, '
      + 'then merge their findings into one verdict list.',
  },
  {
    key: 'feature',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-implementer', label: '开发员1' }, { role: 'team-implementer', label: '开发员2' }],
    instruction: 'Use an Agent Team to build: spawn 1 team-lead agent plus 2 team-implementer agents with clear file-ownership boundaries, '
      + 'and verify integration when they finish.',
  },
  {
    key: 'wechat',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-implementer', label: '选题员' }, { role: 'team-implementer', label: '写稿员' }, { role: 'team-reviewer', label: '审稿员' }, { role: 'team-implementer', label: '排版员' }],
    instruction: 'Use an Agent Team for WeChat official-account work: spawn a topic-planner (选题), a writer (写稿), '
      + 'a reviewer (审稿), and a formatter (排版). The topic-planner proposes titles and angles, the writer drafts, '
      + 'the reviewer checks compliance and typos, and the formatter produces the final HTML. Coordinate through the lead.',
  },
  {
    key: 'miniprogram',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-implementer', label: '前端' }, { role: 'team-implementer', label: '后端' }, { role: 'team-reviewer', label: '测试' }],
    instruction: 'Use an Agent Team for mini-program work: spawn a frontend-dev (前端), a backend-dev (后端), '
      + 'and a tester (测试). The frontend-dev handles WXML/WXSS/JS, the backend-dev handles CloudBase functions and data, '
      + 'and the tester verifies on real device or simulator. Coordinate through the lead.',
  },
  {
    key: 'cchh',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-implementer', label: '架构师' }, { role: 'team-implementer', label: '开发员' }, { role: 'team-reviewer', label: '测试' }, { role: 'team-implementer', label: '文档' }],
    instruction: 'Use an Agent Team for CCHH fork development: spawn an architect (架构), an implementer (实现), '
      + 'a tester (测试), and a docs-writer (文档). The architect reviews the change against upstream, the implementer writes code, '
      + 'the tester runs the suite, and the docs-writer updates README and patch ledger. Coordinate through the lead.',
  },
  {
    key: 'ops',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-debugger', label: '排查员' }, { role: 'team-implementer', label: '修复员' }, { role: 'team-reviewer', label: '验证员' }],
    instruction: 'Use an Agent Team for ops/incident work: spawn a diagnostician (排查), a fixer (修复), '
      + 'and a verifier (验证). The diagnostician reads logs and reproduces the issue, the fixer applies the minimal patch, '
      + 'and the verifier confirms the fix on the live instance. Coordinate through the lead.',
  },
  {
    key: 'research',
    roster: [{ role: 'team-lead', label: '组长' }, { role: 'team-implementer', label: '搜索员' }, { role: 'team-implementer', label: '分析员' }, { role: 'team-reviewer', label: '总结员' }],
    instruction: 'Use an Agent Team for research: spawn a searcher (搜索), an analyst (分析), and a summarizer (总结). '
      + 'The searcher gathers sources, the analyst compares and extracts key points, and the summarizer produces the final brief. '
      + 'Coordinate through the lead.',
  },
]

export function agentTeamPresetInstruction(key: AgentTeamPresetKey | null): string {
  if (!key || key === 'custom') return AGENT_TEAM_REQUEST_INSTRUCTION
  return AGENT_TEAM_PRESETS.find(preset => preset.key === key)?.instruction ?? AGENT_TEAM_REQUEST_INSTRUCTION
}

export function withAgentTeamPresetRequest(key: AgentTeamPresetKey | null, content: string): string {
  const block = `${OPEN_TAG}\n${agentTeamPresetInstruction(key)}\n${CLOSE_TAG}`
  return content ? `${block}\n\n${content}` : block
}

/**
 * Hand-picked roster: "spawn exactly these people". The instruction names the
 * roster so the plan card comes pre-staffed; the message after the block opens
 * a group chat — discuss first, split into tasks only when the user asks.
 */
export function withAgentTeamRosterRequest(roster: AgentTeamRosterEntry[], content: string): string {
  const people = roster
    .map(entry => {
      const who = entry.label ? `${entry.label} (agent type: ${entry.role})` : entry.role
      return entry.model ? `${who} (model: ${entry.model})` : who
    })
    .join(', ')
  const instruction = roster.length > 0
    ? `Use an Agent Team with exactly this roster: ${people}. Name each member with the Chinese role label given above so the user recognizes them, and use the listed agent type for that member's preset. Do not add or drop members. Create the team now with TeamCreate and submit a TeamPlan with an empty task list for the user to approve — do not ask whether to begin, do not describe a plan instead of calling the tools, and do not split the message into tasks. After the user approves, discuss the message below in the group chat; create tasks only if the user explicitly asks for work to be done.`
    : AGENT_TEAM_REQUEST_INSTRUCTION
  const block = `${OPEN_TAG}\n${instruction}\n${CLOSE_TAG}`
  return content ? `${block}\n\n${content}` : block
}

export function isAntigravitySwarmRequest(text: string): boolean {
  return LEADING_SWARM_COMMAND.test(text.trim())
}

/**
 * Antigravity triggers multi-agent swarms via its native `/swarm` slash
 * command. Prefix idempotently so arming the + menu toggle and typing
 * `/swarm ...` manually never double-prefix.
 */
export function withAntigravitySwarmRequest(content: string): string {
  const trimmed = content.trim()
  if (!trimmed) return '/swarm'
  if (LEADING_SWARM_COMMAND.test(trimmed)) return trimmed
  return `/swarm ${trimmed}`
}

/** The user-facing text of a message, with the Agent Team block removed. */
export function stripAgentTeamRequest(text: string): { content: string, requested: boolean } {
  if (!text.includes(OPEN_TAG)) return { content: text, requested: false }
  const content = text.replace(REQUEST_BLOCK, '')
  return content === text ? { content: text, requested: false } : { content, requested: true }
}
