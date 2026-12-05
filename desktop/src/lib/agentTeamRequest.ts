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
export type AgentTeamPresetKey = 'debug' | 'review' | 'feature' | 'custom'

export const AGENT_TEAM_PRESETS: ReadonlyArray<{
  key: AgentTeamPresetKey
  instruction: string
}> = [
  {
    key: 'debug',
    instruction: 'Use an Agent Team to debug: spawn 3 team-debugger agents, each investigating a different hypothesis, '
      + 'and have them report evidence to the lead who synthesizes the root cause.',
  },
  {
    key: 'review',
    instruction: 'Use an Agent Team to review: spawn 3 team-reviewer agents covering security, performance, and architecture, '
      + 'then merge their findings into one verdict list.',
  },
  {
    key: 'feature',
    instruction: 'Use an Agent Team to build: spawn 1 team-lead agent plus 2 team-implementer agents with clear file-ownership boundaries, '
      + 'and verify integration when they finish.',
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

/** One hand-picked teammate: a role the model must staff, optionally on a chosen model. */
export type AgentTeamRosterEntry = {
  role: string
  model?: string
}

/**
 * Hand-picked roster: "spawn exactly these people". The instruction names the
 * roster so the plan card comes pre-staffed; the message after the block opens
 * a group chat — discuss first, split into tasks only when the user asks.
 */
export function withAgentTeamRosterRequest(roster: AgentTeamRosterEntry[], content: string): string {
  const people = roster
    .map(entry => (entry.model ? `${entry.role} (model: ${entry.model})` : entry.role))
    .join(', ')
  const instruction = roster.length > 0
    ? `Use an Agent Team with exactly this roster: ${people}. Do not add or drop members. Create the team now with TeamCreate and submit a TeamPlan with an empty task list for the user to approve — do not ask whether to begin, do not describe a plan instead of calling the tools, and do not split the message into tasks. After the user approves, discuss the message below in the group chat; create tasks only if the user explicitly asks for work to be done.`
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
